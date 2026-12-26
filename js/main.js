// 현장 사진 — app logic. Drawings, photos and records live only in this phone's storage (IndexedDB).
import {
  $, $$, el, uid, dayOf, today, yymmdd, timeOf, dayLabel, addDays, extOf, computeNames, csv,
  makeZip, readZip, imageThumb, videoThumb, toast, shareOrDownload, fmtBytes, withExif, canvasBlob, turnJpeg, turnMovie, shotTime, ownCopy, headOf, isZipHead, withMovieTime, MEMO, grayOf, memoCorner, burnMemo,
} from './util.js';
import * as db from './db.js';
import { PlanView, svg, ptsAttr, centroid, polyDist } from './plan.js';
import { Camera, nativeCapture, sensors, headingToPlan, calibFor, bearingOf, FAN_HALF } from './camera.js';
import { openScan, canvasFromBlob, findPaper } from './scan.js';
import { ledgerXlsx, ledgerPdf, ledgerSlots } from './ledger.js';
import { renderSheets, bindSheets, sheetsState, openSheetAt } from './sheets.js';
import { openDialog, confirmBox, alertBox, promptText, choose, offerFile, busy, pickFiles } from './ui.js';
import { askAI, aiErrorText } from './ai.js';
import { makeRoomEditor, applyRoomsFile } from './roomedit.js';

const APP_VERSION = '1.26.2';
const APP_DATE = '2026-12-24';

// Start screen: shows the running version (the one this code is) long enough to read, then fades out. A tap skips it.
// The gauge fills 0 → 100 %: it follows the start-up steps, never runs ahead of them, and is paced so it reaches 100 %
// just as the screen closes (a quick start fills it smoothly over the 2.5 s instead of jumping and waiting).
// iOS closes a home-screen app it has not shown for a while (or when it needs the memory), and it then starts again
// from nothing. Where you were is kept (localStorage, this phone only), so such a restart opens right there, without
// the start screen's wait and without waiting on the network for a new version.
const RESUME_KEY = 'fp-resume';
const RESUME = (() => {
  try {
    const r = JSON.parse(localStorage.getItem(RESUME_KEY) || 'null');
    return r && Date.now() - r.t < 12 * 3600e3 && r.v === APP_VERSION ? r : null;
  } catch (e) { return null; }
})();
const SPLASH_MIN_MS = RESUME ? 0 : 2500;
const SPLASH_FROM = performance.now();
const SPL = { real: 0 };
function splashProgress(p) { SPL.real = Math.max(SPL.real, p); }
function splashTick() {
  const sp = document.getElementById('splash'), fill = document.getElementById('splashFill'), pct = document.getElementById('splashPct');
  if (!sp || !fill) return;
  const clock = Math.min(100, ((performance.now() - SPLASH_FROM) / SPLASH_MIN_MS) * 100);
  const v = Math.min(SPL.real, clock);
  fill.style.width = `${v}%`;
  if (pct) pct.textContent = `${Math.floor(v)}%`;
  if (!sp.dataset.closing) requestAnimationFrame(splashTick);
}
{
  const v = document.getElementById('splashVer');
  if (v) v.textContent = `버전 ${APP_VERSION} · ${APP_DATE}`;
  const sp = document.getElementById('splash');
  if (sp) sp.addEventListener('click', () => hideSplash(true));
  requestAnimationFrame(splashTick);
}
function hideSplash(now) {
  const sp = document.getElementById('splash');
  if (!sp || sp.dataset.closing) return;
  splashProgress(100);
  const wait = now ? 0 : Math.max(0, SPLASH_MIN_MS - (performance.now() - SPLASH_FROM));
  setTimeout(() => {
    if (sp.dataset.closing) return;
    sp.dataset.closing = '1';
    sp.classList.add('out');
    setTimeout(() => sp.remove(), 320);
  }, wait);
}
const DEG = Math.PI / 180;
const PDF_ID = '__pdf';

// ================================================================ state
const S = {
  pkg: null, floors: [], floorCache: new Map(),
  items: [], byId: new Map(), names: null, pc: new Set(),
  settings: { capture: 'app', calib: 0, lastBackup: 0, capFloor: null, showRooms: false, lensId: null, zoom: 1, tbmName: '건축' },
  tab: null, day: today(), planFloor: null, planSel: null, issueFilter: 'open',
  mode: 'normal', fixOf: null, tbmCount: 0, scan: false,
  lastSetup: null, swReg: null,
  shared: new Set(), // ids already shared or zipped out of the app (kept apart from the records so a save never races it)
};
const vis = () => S.items.filter((i) => !i.draft);
const north = () => (S.pkg && S.pkg.north && S.pkg.north.cw) || 0;
// B3 → B3F, F1 → 1F, RF stays RF (short, fits the chips)
const floorShort = (key) => { const m = /^B(\d+)$/.exec(key || ''); if (m) return `B${m[1]}F`; const n = /^F(\d+)$/.exec(key || ''); return n ? `${n[1]}F` : (key || ''); };
const floorLabel = (key) => floorShort(key);
const saveSettings = () => db.kvSet('settings', S.settings).catch(() => {});
const r2 = (v) => Math.round(v * 100) / 100;
const r3 = (v) => Math.round(v * 1000) / 1000;
const dayStart = (day) => { const [y, m, d] = day.split('-').map(Number); return new Date(y, m - 1, d).getTime(); };
const daysBetween = (a, b) => Math.round((dayStart(b) - dayStart(a)) / 864e5);
const md = (day) => `${+day.slice(5, 7)}/${+day.slice(8, 10)}`;

function setItems(list) {
  S.items = list.sort((a, b) => a.ts - b.ts);
  S.byId = new Map(S.items.map((i) => [i.id, i]));
  S.names = null;
}
function names() { if (!S.names) S.names = computeNames(vis(), tbmLabels()[0]); return S.names; }
// TBM photos are named by trade: "261102 건축", "261102 안전_2" …
function tbmLabels() {
  const a = S.settings.tbmLabels && S.settings.tbmLabels.length ? S.settings.tbmLabels : [S.settings.tbmName || '건축', '안전', '전기'];
  return [...new Set(a.map((x) => String(x).trim()).filter(Boolean))];
}
const tbmOf = (it) => it.tbmLabel || tbmLabels()[0];
function nameOf(it) { return (names().get(it.id) || it.id) + '.' + extOf(it); }
function remember(it) {
  if (S.byId.has(it.id)) { const k = S.items.findIndex((x) => x.id === it.id); S.items[k] = it; }
  else { S.items.push(it); S.items.sort((a, b) => a.ts - b.ts); }
  S.byId.set(it.id, it);
  S.names = null;
}
async function putItem(it, blob, thumb) {
  it.mt = Date.now(); // last change, for sending only what is new to another device
  await db.saveItem(it, blob || null, thumb || null);
  remember(it);
  return it;
}
async function putRecords(list) {
  if (!list.length) return;
  const now = Date.now();
  for (const it of list) it.mt = now;
  await db.putMany('items', list);
  for (const it of list) remember(it);
}
async function removeItem(id) {
  const it = S.byId.get(id);
  if (!it) return;
  await db.deleteItem(id);
  S.items = S.items.filter((x) => x.id !== id);
  S.byId.delete(id);
  S.names = null;
  dropThumb(id);
  if (it.fixOf) {
    const o = S.byId.get(it.fixOf);
    if (o && o.issue && o.issue.fixId === id) await putItem({ ...o, issue: { status: 'open' } });
  }
  if (it.issue && it.issue.fixId) {
    const f = S.byId.get(it.issue.fixId);
    if (f && f.fixOf === id) await putItem({ ...f, fixOf: null });
  }
}

// thumbnails as object URLs, the oldest let go after a while
const thumbUrls = new Map();
function thumbUrl(id) {
  let p = thumbUrls.get(id);
  if (!p) {
    p = db.get('thumbs', id).then((r) => (r && r.blob ? URL.createObjectURL(r.blob) : '')).catch(() => '');
    thumbUrls.set(id, p);
    if (thumbUrls.size > 600) {
      const [k, old] = thumbUrls.entries().next().value;
      thumbUrls.delete(k);
      old.then((u) => u && URL.revokeObjectURL(u));
    }
  }
  return p;
}
function dropThumb(id) {
  const p = thumbUrls.get(id);
  if (p) { thumbUrls.delete(id); p.then((u) => u && URL.revokeObjectURL(u)); }
}

// ================================================================ drawings
async function getFloor(key) {
  if (!key) return null;
  let f = S.floorCache.get(key);
  if (!f) { f = await db.get('floors', key); if (f) S.floorCache.set(key, f); }
  return f || null;
}
async function getPdfBlob() { const r = await db.get('files', PDF_ID); return r ? r.blob : null; }
function memMap(fl) {
  if (!fl._byId) Object.defineProperty(fl, '_byId', { value: new Map(fl.members.map((m) => [m.id, m])) });
  return fl._byId;
}
const memberOf = (fl, ref) => (fl && typeof ref.id === 'number' ? memMap(fl).get(ref.id) || null : null);

const PV = new PlanView(getPdfBlob);
const planViews = {};
let planCtx = null;
// 실 고치기: when it closes, photos on that floor take their room from the new outlines
async function refitRooms(key) {
  const fl = await getFloor(key), ch = [];
  if (!fl) return 0;
  for (const it of S.items) {
    if (it.floor !== key || !it.pin) continue;
    const room = PV.roomAt(it.area ? areaMid(it.area) : it.pin, fl);
    const nr = room ? { code: room.code || '', name: room.name || '', type: room.type || '' } : null;
    if ((nr ? nr.code + '|' + nr.name : '') !== (it.room ? (it.room.code || '') + '|' + (it.room.name || '') : '')) ch.push({ ...it, room: nr });
  }
  if (ch.length) await putRecords(ch);
  return ch.length;
}
const RE = makeRoomEditor({ PV, usePlan: (ctx) => usePlan(ctx), getFloor, forgetFloors: () => S.floorCache.clear(), onClose: async (key, changed) => {
  if (changed) {
    const n = await refitRooms(key);
    if (n) toast(`사진 ${n}장의 실 이름을 새 경계에 맞췄어요`, 2400);
  }
  if (S.tab === 'plan') renderPlanTab();
} });

// Puts the shared drawing view into a screen, with that screen's tap handler and overlay.
async function usePlan(ctx) {
  if (planCtx && PV.floor && planCtx.save !== false) (planViews[planCtx.name] ||= {})[PV.floor.key] = PV.getView();
  planCtx = ctx;
  PV.onTap = ctx.onTap || null;
  PV.drawStatic = ctx.drawStatic || null;
  PV.drawDynamic = ctx.drawDynamic || null;
  PV.onPress = ctx.onPress || null;
  PV.onHold = ctx.onHold || null;
  PV.onDragStart = ctx.onDragStart || null;
  PV.onDrag = ctx.onDrag || null;
  PV.onDragEnd = ctx.onDragEnd || null;
  PV.onBox = ctx.onBox || null;
  PV.hideLoupe();
  PV.mount(ctx.host);
  const fl = await getFloor(ctx.floor);
  if (planCtx !== ctx) return;
  await PV.setFloor(fl, true);
  if (planCtx !== ctx || !fl) return;
  PV.showRooms(!!ctx.rooms);
  await new Promise((r) => requestAnimationFrame(() => r()));
  if (planCtx !== ctx) return;
  PV.fit();
  const saved = (planViews[ctx.name] || {})[ctx.floor];
  if (ctx.focusBox) PV.focusOn(ctx.focusBox);
  else if (ctx.focus) PV.focus(ctx.focus, ctx.focusScale);
  else if (saved) PV.setView({ s: saved.s, tx: saved.tx, ty: saved.ty });
  PV.refresh();
}
function restorePlan() {
  if (!$('#sheet').hidden) return usePlan(sheetCtx(false));
  if (!$('#viewer').hidden && V.item && V.item.floor && V.item.pin) return usePlan(viewerCtx(V.item));
  if (S.tab === 'plan') return usePlan(planTabCtx());
  return null;
}
function pinMark(g, p, px, cls) {
  svg('circle', { cx: p[0], cy: p[1], r: 7 * px, class: cls, 'stroke-width': 2 * px }, g);
}
function slabMark(g, p, px, ghost) {
  const sp = PV.slabAt(p);
  if (sp) { svg('polygon', { points: ptsAttr(sp.pts), class: ghost ? 'm-slab ghost' : 'm-slab' }, g); return; }
  svg('rect', { x: p[0] - 4.5 * px, y: p[1] - 4.5 * px, width: 9 * px, height: 9 * px, class: ghost ? 'slab-mk ghost' : 'slab-mk', 'stroke-width': 1.5 * px }, g);
}

// ================================================================ direction
function angDiff(a, b) { let d = a - b; while (d > Math.PI) d -= 2 * Math.PI; while (d < -Math.PI) d += 2 * Math.PI; return d; }
// st: {pin, members, noMember, manualDir}; item gives the lens and the compass reading
// The fan is the camera's view from where you stood: always the same length, as wide as the lens sees (0.5× wide,
// 2× narrow; a sideways photo sees wider). Where it points: the photographed box or members, else the tapped direction,
// else the compass. What exactly was photographed is the box or the members, drawn on their own.
const FAN_R = 35;
const FAN_HALF_SIDE = { '0.5x': 53, '1x': 34, '2x': 19, native: 34 };
function fanHalf(item) { const t = item && item.w > item.h ? FAN_HALF_SIDE : FAN_HALF; return ((item && t[item.lens]) || t['1x']) * DEG; }
const areaMid = (a) => [(a[0] + a[2]) / 2, (a[1] + a[3]) / 2];
// the spot the photo is about: the box's middle, or the members' tapped points
function aimOf(st) {
  if (st.area) return areaMid(st.area);
  if (!st.noMember && st.members && st.members.length) return st.members.reduce((a, r) => [a[0] + r.at[0] / st.members.length, a[1] + r.at[1] / st.members.length], [0, 0]);
  return null;
}
// the part of the drawing a photo covers: its fan and what it looks at
function reachOf(it) {
  const xs = [it.pin[0] - FAN_R, it.pin[0] + FAN_R], ys = [it.pin[1] - FAN_R, it.pin[1] + FAN_R];
  if (it.area) { xs.push(it.area[0], it.area[2]); ys.push(it.area[1], it.area[3]); }
  if (!it.noMember) for (const r of it.members || []) { xs.push(r.at[0]); ys.push(r.at[1]); }
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}
// What the fan shows: from where you stood (the pin), toward what was photographed (or the compass), as wide as the
// lens sees, as far as the view goes: it stops at the first wall, FAN_R at most (about 10 m on these drawings).
// A wall the pin sits on or right beside (within 1.5 pt, a tap is not that exact) does not block.
function wallsOf(fl) {
  if (!fl._walls) {
    Object.defineProperty(fl, '_walls', { value: fl.members.filter((m) => m.type === '벽' && m.pts && m.pts.length > 2).map((m) => {
      const xs = m.pts.map((q) => q[0]), ys = m.pts.map((q) => q[1]);
      return { pts: m.pts, box: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)] };
    }) });
  }
  return fl._walls;
}
function fanPoints(fl, pin, fan) {
  const r = fan.r, near = 1.5, segs = [];
  for (const w of fl ? wallsOf(fl) : []) {
    const b = w.box;
    if (b[0] > pin[0] + r || b[2] < pin[0] - r || b[1] > pin[1] + r || b[3] < pin[1] - r) continue;
    if (polyDist(pin, w.pts) < near) continue;
    for (let i = 0, j = w.pts.length - 1; i < w.pts.length; j = i++) segs.push([w.pts[j], w.pts[i]]);
  }
  const n = Math.max(8, Math.ceil((fan.half * 2) / (Math.PI / 180))), out = [];
  for (let k = 0; k <= n; k++) {
    const a = fan.dir - fan.half + (fan.half * 2 * k) / n, dx = Math.cos(a), dy = Math.sin(a);
    let t = r;
    for (const [p, q] of segs) {
      const ex = q[0] - p[0], ey = q[1] - p[1], den = dx * ey - dy * ex;
      if (Math.abs(den) < 1e-9) continue;
      const wx = p[0] - pin[0], wy = p[1] - pin[1], tt = (wx * ey - wy * ex) / den, u = (wx * dy - wy * dx) / den;
      if (tt > 0 && tt < t && u >= 0 && u <= 1) t = tt;
    }
    out.push([pin[0] + dx * t, pin[1] + dy * t]);
  }
  return out;
}
const fanD = (fl, pin, fan) => `M${pin[0]},${pin[1]} ` + fanPoints(fl, pin, fan).map((q) => `L${q[0].toFixed(2)},${q[1].toFixed(2)}`).join(' ') + ' Z';
// a fan as it is drawn now (older photos kept other sizes)
const fanOf = (it) => (it.fan ? { ...it.fan, r: FAN_R, half: fanHalf(it) } : null);
function computeFan(st, item) {
  if (!st.pin) return null;
  const half0 = fanHalf(item);
  if (st.area) {
    const t = areaMid(st.area);
    if (Math.hypot(t[0] - st.pin[0], t[1] - st.pin[1]) > 0.3) return { dir: r3(Math.atan2(t[1] - st.pin[1], t[0] - st.pin[0])), half: r3(half0), r: FAN_R, src: 'area' };
  }
  if (!st.noMember && st.members && st.members.length) {
    const vs = [];
    for (const r of st.members) {
      const v = [r.at[0] - st.pin[0], r.at[1] - st.pin[1]];
      const L = Math.hypot(v[0], v[1]);
      if (L > 0.3) vs.push([v[0], v[1], L]);
    }
    if (vs.length) {
      let sx = 0, sy = 0;
      for (const v of vs) { sx += v[0] / v[2]; sy += v[1] / v[2]; }
      const dir = Math.atan2(sy, sx);
      return { dir: r3(dir), half: r3(half0), r: FAN_R, src: 'members' };
    }
  }
  if (st.manualDir != null) return { dir: st.manualDir, half: r3(half0), r: FAN_R, src: 'manual' };
  const h = headingToPlan(item.heading, north(), S.settings.calib);
  if (h != null) return { dir: r3(h), half: r3(half0), r: FAN_R, src: 'compass' };
  return null;
}
const DIRS = ['북', '북동', '동', '남동', '남', '남서', '서', '북서'];
function bearingText(theta) { const b = bearingOf(theta, north()); return `${DIRS[Math.round(b / 45) % 8]} ${b}°`; }
const SRC = { members: '부재 기준', area: '범위 기준', manual: '직접 지정', compass: '나침반' };
const LENS = { '0.5x': '0.5× 초광각', '1x': '1×', '2x': '2×', native: '기본 카메라', album: '앨범', scan: '문서 스캔' };
const pitchText = (p) => (p == null ? '' : `${p > 0 ? '+' : ''}${p}°${p <= -20 ? ' (아래)' : p >= 20 ? ' (위)' : ''}`);

function placeText(it) {
  if (it.tbm) return 'TBM';
  if (it.doc) return '문서';
  const sr = seriesOf(it);
  if (sr) return sr.base; // a numbered photo: what was written before _01 is its place
  if (!it.pin) return '위치 없음';
  return it.room ? it.room.name : floorLabel(it.floor);
}
// a column's size and bars from the column schedule (기둥 일람표) carried in the drawing file, for that floor
function colSpec(floorKey, mark) {
  const c = S.pkg && S.pkg.columns && mark ? S.pkg.columns[mark] : null;
  const r = c && floorKey ? c[floorKey] : null;
  if (!r) return '';
  const hoop = r.mid && r.end && r.end !== r.mid ? `대근 ${r.mid} (상·하부 ${r.end})` : r.mid ? `대근 ${r.mid}` : '';
  return [r.size, r.main ? `주근 ${r.main}` : '', hoop, r.steel ? `철골 ${r.steel}` : ''].filter(Boolean).join(' · ');
}
// bars of a member from the drawing file: columns (기둥 일람표), walls (벽체 배근 일람표), basement walls (지하 외벽 배근도,
// per storey and face). Plan marks may carry the thickness: "RW2C(500)".
function memberSpec(floorKey, m) {
  if (!m || !m.mark) return '';
  const col = colSpec(floorKey, m.mark);
  if (col) return col;
  const P = S.pkg || {}, mt = /^(.*?)\((\d+)\)$/.exec(m.mark), base = mt ? mt[1] : m.mark, thick = mt ? mt[2] : '';
  const w = P.walls && P.walls[base], r = w && w[floorKey];
  if (r && r.v && r.v !== '-') return [r.t ? `두께 ${r.t}` : '', `수직 ${r.v}`, r.h ? `수평 ${r.h}` : '', r.add && r.add !== '-' ? `보강 ${r.add}` : ''].filter(Boolean).join(' · ');
  const rw = P.rw && P.rw[base], s = rw && (rw[floorKey] || rw.all);
  if (s) return [thick ? `두께 ${thick}` : '', s.in && s.in.length ? `내부 ${s.in.join(', ')}` : '', s.out && s.out.length ? `외부 ${s.out.join(', ')}` : ''].filter(Boolean).join(' · ');
  return '';
}
// ---------------------------------------------------------------- numbered photos
// A memo whose first line ends in _01, _02 … belongs to a series ("D구간 B2F 합벽 재려분리_03"). The app suggests the next
// number while shooting, numbers chosen photos in one go, and tells when a series is complete: numbers 1..N with no
// gap or repeat, and no un-numbered photo in the middle of it (or right after it in the same room).
const SERIES_RE = /^(.*\S)\s*_(\d{1,3})\s*$/;
function seriesOf(it) {
  const m = SERIES_RE.exec(((it && it.memo) || '').split('\n')[0]);
  return m ? { base: m[1].trim(), n: +m[2], w: m[2].length } : null;
}
const numText = (base, n, w = 2) => `${base}_${String(n).padStart(w, '0')}`;
// the memo with its first line set to the numbered name (other lines kept)
function withNumber(memo, base, n, w) {
  const lines = (memo || '').split('\n');
  if (SERIES_RE.test(lines[0])) lines[0] = numText(base, n, w); else lines.unshift(numText(base, n, w));
  return lines.filter((l, i) => i === 0 || l.trim()).join('\n');
}
function allSeries() {
  const map = new Map(), list = vis().filter((i) => !i.draft);
  for (const it of list) {
    const s = seriesOf(it);
    if (!s) continue;
    if (!map.has(s.base)) map.set(s.base, { base: s.base, w: s.w, items: [] });
    map.get(s.base).items.push({ it, n: s.n });
  }
  const near = (a, b) => (a.room && b.room && a.room.name === b.room.name) || (a.members || []).some((m) => (b.members || []).some((x) => x.id === m.id));
  for (const g of map.values()) {
    g.items.sort((a, b) => a.n - b.n || a.it.ts - b.it.ts);
    const ns = g.items.map((x) => x.n);
    g.max = Math.max(...ns);
    g.missing = [];
    for (let k = 1; k <= g.max; k++) if (!ns.includes(k)) g.missing.push(k);
    g.dup = [...new Set(ns.filter((n, i) => ns.indexOf(n) !== i))];
    const ts = g.items.map((x) => x.it.ts), t0 = Math.min(...ts), t1 = Math.max(...ts);
    const floors = new Set(g.items.map((x) => x.it.floor).filter(Boolean)), ids = new Set(g.items.map((x) => x.it.id));
    const last = g.items.find((x) => x.it.ts === t1).it;
    g.loose = list.filter((i) => !ids.has(i.id) && !i.tbm && !i.doc && !seriesOf(i) && (
      (i.ts > t0 && i.ts < t1 && (!i.floor || !floors.size || floors.has(i.floor))) || // in the middle of the series
      (i.ts > t1 && i.ts - t1 < 15 * 60e3 && near(i, last)))); // just after it, same room or member
    g.days = new Set(g.items.map((x) => x.it.day));
    g.done = !g.missing.length && !g.dup.length && !g.loose.length;
  }
  return [...map.values()];
}
// the series being shot now: the latest numbered photo of today, within the hour
function activeSeries() {
  const t = vis().filter((i) => i.day === today() && !i.draft && seriesOf(i)).sort((a, b) => b.ts - a.ts)[0];
  if (!t || Date.now() - t.ts > 60 * 60e3) return null;
  const s = seriesOf(t), g = allSeries().find((x) => x.base === s.base);
  return { base: s.base, w: s.w, next: (g ? g.max : s.n) + 1 };
}
function seriesState(g) {
  if (g.done) return `끝 · ${numText('', 1, g.w).slice(1)}–${numText('', g.max, g.w).slice(1)}`;
  return [g.missing.length ? `빠진 번호 ${g.missing.map((n) => numText('', n, g.w).slice(1)).join(', ')}` : '',
    g.dup.length ? `겹친 번호 ${g.dup.map((n) => numText('', n, g.w).slice(1)).join(', ')}` : '',
    g.loose.length ? `번호 없는 사진 ${g.loose.length}장` : ''].filter(Boolean).join(' · ');
}
function renderSeriesCard(day) {
  const card = $('#seriesCard'), list = allSeries().filter((g) => g.days.has(day));
  card.hidden = !list.length;
  if (!list.length) return;
  card.replaceChildren(el('h3', {}, '번호 붙인 사진', el('small', { class: list.every((g) => g.done) ? 'ok' : 'warn' }, list.every((g) => g.done) ? '모두 끝' : '확인할 것 있음')),
    ...list.map((g) => el('div', { class: 'series-row' + (g.done ? ' done' : '') },
      el('button', { class: 'series-txt', onclick: () => openViewer((g.loose[0] || g.items[0].it).id) },
        el('b', {}, g.base), el('small', {}, `${g.items.length}장 · ${seriesState(g)}`)),
      g.done ? null : el('button', { class: 'btn small', onclick: () => renumber(g) }, '다시 매기기'))));
}
// numbers the series (and the un-numbered photos found in it) again from 01, in the order they were taken
async function renumber(g) {
  const all = [...g.items.map((x) => x.it), ...g.loose].sort((a, b) => a.ts - b.ts);
  const ok = await confirmBox('번호 다시 매기기', `"${g.base}" ${all.length}장을 찍은 순서대로 ${numText('', 1, g.w).slice(1)}부터 다시 붙여요.` + (g.loose.length ? `\n번호 없던 ${g.loose.length}장도 넣어요.` : ''), '다시 매기기');
  if (!ok) return;
  await putRecords(all.map((it, i) => ({ ...it, ...memoPatch(it, withNumber(it.memo, g.base, i + 1, g.w)) })));
  renderCurrent();
  toast(`${all.length}장에 번호를 붙였어요`);
}
// number the chosen photos: the series' next numbers, in the order they were taken
async function numberSelected(sel) {
  const act = activeSeries(), first = sel.map(seriesOf).find(Boolean);
  const guess = first ? first.base : act ? act.base : ((sel[0].memo || '').split('\n')[0] || '').trim();
  const base = await promptText(`번호 붙이기 · ${sel.length}장`, guess, { multiline: false, placeholder: '예: D구간 B2F 합벽 재려분리', hint: '이 이름 뒤에 _01, _02 …가 찍은 순서대로 붙어요. 이미 있는 번호 다음부터 이어 붙여요.' });
  if (!base) return;
  const g = allSeries().find((x) => x.base === base), w = g ? g.w : 2;
  let n = g ? g.max : 0;
  const todo = sel.filter((i) => { const s = seriesOf(i); return !s || s.base !== base; }).sort((a, b) => a.ts - b.ts);
  await putRecords(todo.map((it) => ({ ...it, ...memoPatch(it, withNumber(it.memo, base, ++n, w)) })));
  D.selecting = false;
  D.sel.clear();
  renderDays();
  toast(`${todo.length}장에 번호를 붙였어요 (${numText('', n - todo.length + 1, w).slice(1)}–${numText('', n, w).slice(1)})`);
}
// what goes on a shared photo: where it was taken (층 · 실 · 그리드 · 부재), then the memo
function photoText(it) {
  const where = it.tbm || it.doc || !it.pin || seriesOf(it) || S.settings.placeOn === false ? '' // a numbered memo says where itself
    : [floorLabel(it.floor), it.room ? it.room.name : '', it.noMember ? '' : memberText(it)].filter(Boolean).join(' · ');
  return [where, it.memo || ''].filter(Boolean).join('\n');
}
function memberText(it) {
  if (it.noMember) return '부재 없음';
  return (it.members || []).map((m) => m.mark || m.type).join(' · ');
}
function issueText(it) {
  if (!it.issue) return '';
  if (it.issue.status === 'done') return `조치 완료${it.issue.fixedDay ? ' · ' + md(it.issue.fixedDay) : ''}`;
  const n = daysBetween(it.day, today());
  return n > 0 ? `미조치 · ${n + 1}일째` : '미조치 · 오늘';
}
function setupOf(it) {
  return {
    floor: it.floor, pin: it.pin ? [...it.pin] : null, members: (it.members || []).map((m) => ({ ...m })),
    noMember: !!it.noMember, manualDir: it.fan && it.fan.src === 'manual' ? it.fan.dir : null, day: it.day, ts: it.ts,
    area: it.area ? [...it.area] : null, areaMode: !!it.area,
  };
}

// ================================================================ camera tab
const cam = new Camera($('#camVideo'));
let camBusy = false;

function showCamStart(msg, label, fn) {
  $('#camStartMsg').textContent = msg;
  const b = $('#camStartBtn');
  b.textContent = label;
  b.onclick = fn;
  $('#camStart').hidden = false;
}
const hideCamStart = () => { $('#camStart').hidden = true; };

// A home screen app on iPhone asks for camera permission on every launch, and again whenever the camera has been
// off for a while. So the camera is switched on once and kept running while you look at other tabs or leave the
// app briefly; it is switched off only after some minutes away from the camera tab.
const CAM_IDLE_MS = 5 * 60e3;
let camStopTimer = 0;
function scheduleCamStop() {
  clearTimeout(camStopTimer);
  camStopTimer = setTimeout(() => { if (S.tab !== 'camera' && $('#sheet').hidden) cam.stop(); }, CAM_IDLE_MS);
}

async function startCamera() {
  if (S.tab !== 'camera' || !$('#sheet').hidden || document.hidden || !S.pkg) return;
  clearTimeout(camStopTimer);
  if (S.settings.capture === 'native') {
    cam.stop();
    $('#camLens').replaceChildren();
    showCamStart('기본 카메라로 찍게 설정되어 있어요. 셔터를 누르면 기본 카메라가 열려요.', '기본 카메라 열기', () => shootNative('photo'));
    return;
  }
  if (cam.active) {
    hideCamStart();
    cam.video.play().catch(() => {});
    const tr = cam.track;
    // iOS mutes the camera while the app is in the background; it normally comes back by itself
    if (tr && tr.muted) setTimeout(() => { if (S.tab === 'camera' && cam.track === tr && tr.muted) { cam.stop(); startCamera(); } }, 1500);
    return;
  }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    showCamStart('여기서는 앱 카메라를 쓸 수 없어요. 기본 카메라로 찍어 주세요.', '기본 카메라 열기', () => shootNative('photo'));
    return;
  }
  if (camBusy) return;
  camBusy = true;
  try {
    // always 1× on the main camera when the camera starts
    try { await cam.start(S.settings.wideId || undefined); }
    catch (e) {
      if (!S.settings.wideId || (e && e.name === 'NotAllowedError')) throw e;
      S.settings.wideId = null;
      saveSettings();
      await cam.start();
    }
    if (S.tab !== 'camera') scheduleCamStop();
    hideCamStart();
    renderLenses().then(placeToast, placeToast);
  } catch (e) {
    const denied = e && (e.name === 'NotAllowedError' || e.name === 'SecurityError');
    showCamStart(denied ? '카메라 권한이 필요해요. 버튼을 누르고 "허용"을 눌러 주세요.' : `카메라를 켜지 못했어요 (${(e && (e.message || e.name)) || '알 수 없음'}).`,
      '카메라 켜기', () => startCamera());
  } finally { camBusy = false; }
}

async function renderLenses() {
  const box = $('#camLens');
  const L = await cam.lenses();
  const uw = L.find((l) => l.zoom === '0.5x'), wide = L.find((l) => l.zoom === '1x');
  if (wide && S.settings.wideId !== wide.id) { S.settings.wideId = wide.id; saveSettings(); }
  cam.lens = (uw && cam.deviceId === uw.id) || cam.zoom < 1 ? '0.5x' : cam.zoom >= 2 ? '2x' : '1x';
  // 0.5× is the ultra wide camera; 1× and 2× are the main camera. Without a separate ultra wide camera,
  // a camera whose own zoom goes below 1 gives 0.5× by zooming out.
  const caps = cam.track && cam.track.getCapabilities ? cam.track.getCapabilities() : null;
  const zoomOut = !uw && caps && caps.zoom && caps.zoom.min < 1;
  const opts = [...(uw ? [{ key: '0.5x', id: uw.id, z: 1 }] : zoomOut ? [{ key: '0.5x', id: wide ? wide.id : null, z: Math.max(0.5, caps.zoom.min) }] : []),
    { key: '1x', id: wide ? wide.id : null, z: 1 }, { key: '2x', id: wide ? wide.id : null, z: 2 }];
  lensOpts = opts;
  box.replaceChildren(...opts.map((o) => el('button', {
    'aria-pressed': String(o.key === cam.lens), onclick: () => pickLens(o),
  }, o.key.replace('x', '×'))));
}
// pinch on the viewfinder, like the phone camera: spread to zoom in (camera zoom if Safari offers it, else the middle
// of the picture, up to 5×), pinch below 1× to go to the 0.5× camera, spread on 0.5× to come back to 1×
let lensOpts = [];
function bindCamPinch() {
  const v = $('.cam-view');
  let P = null, want = null, running = false, tagTimer = 0;
  const dist = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY) || 1;
  const tag = (z) => {
    let t = $('#camZoomTag');
    if (!t) { t = el('div', { id: 'camZoomTag', class: 'zoom-tag' }); v.append(t); }
    t.textContent = `${Math.round(z * 10) / 10}×`;
    t.hidden = false;
    clearTimeout(tagTimer);
    tagTimer = setTimeout(() => { t.hidden = true; }, 900);
  };
  const run = async () => { // one zoom change at a time, always the latest
    if (running || want == null) return;
    running = true;
    const z = want;
    want = null;
    try { await cam.setZoom(z); } catch (e) { /* stays */ }
    running = false;
    if (want != null) run();
  };
  const maxZoom = () => { const c = cam.track && cam.track.getCapabilities ? cam.track.getCapabilities() : null; return Math.min(c && c.zoom && c.zoom.max > 1 ? c.zoom.max : 5, 10); };
  v.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 2 || !cam.active) return;
    const c = cam.track && cam.track.getCapabilities ? cam.track.getCapabilities() : null;
    if (cam.recording && !(c && c.zoom)) return; // the middle-of-the-picture zoom would not be in the video
    e.preventDefault();
    P = { d: dist(e.touches), z: cam.zoom || 1, lens: cam.lens, r: 1 };
  }, { passive: false });
  v.addEventListener('touchmove', (e) => {
    if (!P || e.touches.length !== 2) return;
    e.preventDefault();
    P.r = dist(e.touches) / P.d;
    if (P.lens === '0.5x') { tag(Math.max(0.5, Math.min(1, 0.5 * P.r))); return; } // the switch happens on lifting
    const z = Math.max(1, Math.min(maxZoom(), P.z * P.r));
    tag(P.z * P.r < 0.85 && lensOpts.some((o) => o.key === '0.5x') ? 0.5 : z);
    want = z;
    run();
  }, { passive: false });
  const end = (e) => {
    if (!P || e.touches.length >= 2) return;
    const p = P;
    P = null;
    const uw = lensOpts.find((o) => o.key === '0.5x'), one = lensOpts.find((o) => o.key === '1x');
    if (p.lens === '0.5x' && p.r > 1.5 && one) pickLens(one);
    else if (p.lens !== '0.5x' && p.z * p.r < 0.85 && uw) pickLens(uw);
    else setTimeout(renderLenses, 150);
  };
  v.addEventListener('touchend', end);
  v.addEventListener('touchcancel', end);
}
async function pickLens(o) {
  if (camBusy || o.key === cam.lens) return;
  camBusy = true;
  try {
    if (o.id ? cam.deviceId !== o.id : cam.lens === '0.5x' && cam.zoom >= 1) await cam.start(o.id || undefined);
    await cam.setZoom(o.z);
  } catch (e) {
    toast('이 렌즈는 켤 수 없어요');
    try { await cam.start(); } catch (e2) { /* shown on next start */ }
  } finally { camBusy = false; }
  renderLenses();
}

// a small sign on the viewfinder when the photo will be saved turned (phone held sideways)
function renderCamTurn() {
  const t = $('#camTurn');
  if (!t) return;
  const k = sensors.extraTurn();
  t.hidden = !k;
  t.textContent = k === 180 ? '거꾸로 → 바로 세워 저장' : '가로로 저장';
}
function renderCamTop() {
  $('#camFloor').textContent = floorLabel(S.settings.capFloor) || '층 선택';
  renderCamTurn();
  renderCamBanner();
  renderCamLast();
}
function renderCamLast() {
  const v = vis();
  const last = v[v.length - 1];
  const btn = $('#camLast');
  if (!last) { btn.style.backgroundImage = ''; btn.onclick = null; return; }
  thumbUrl(last.id).then((u) => { btn.style.backgroundImage = u ? `url("${u}")` : ''; });
  btn.onclick = () => openViewer(last.id, { all: true });
}
function renderCamBanner() {
  const b = $('#camBanner');
  if (S.mode === 'tbm') {
    // which trade the next TBM photo is for; each key shows today's count
    const cur = S.tbmLabel && tbmLabels().includes(S.tbmLabel) ? S.tbmLabel : (S.tbmLabel = tbmLabels()[0]);
    const todays = vis().filter((i) => i.tbm && i.day === today());
    b.className = 'cam-banner tbm';
    b.replaceChildren(el('span', {}, 'TBM'),
      el('div', { class: 'tbm-keys' }, ...tbmLabels().map((l) => el('button', {
        'aria-pressed': String(l === cur), onclick: () => { S.tbmLabel = l; renderCamBanner(); },
      }, l, el('small', {}, ' ' + todays.filter((i) => tbmOf(i) === l).length)))),
      el('button', { onclick: endTbm }, '끝내기 ✕'));
    b.hidden = false;
  } else if (S.mode === 'target' && S.target) {
    b.className = 'cam-banner tbm';
    b.replaceChildren(el('span', {}, `${S.target.mark} 사진 찍는 중 · ${floorShort(S.target.floor)} · ${S.targetCount}장`), el('button', { onclick: endTarget }, '끝내기 ✕'));
    b.hidden = false;
  } else if (S.mode === 'fix') {
    const o = S.byId.get(S.fixOf);
    b.className = 'cam-banner';
    b.replaceChildren(el('span', {}, `조치 후 사진 · ${o ? placeText(o) + (memberText(o) ? ' ' + memberText(o) : '') : ''}`), el('button', { onclick: cancelFix }, '취소'));
    b.hidden = false;
  } else b.hidden = true;
}

async function onShutter() {
  if (cam.recording) { recPhoto(); return; }
  if (!sensors.asked) sensors.requestPermission();
  if (S.settings.capture === 'native' || !cam.active) { shootNative('photo'); return; }
  if (camBusy) return;
  await sensors.ready(); // first shot of the session: know how the phone is held before taking it
  if (S.scan) {
    let c = null;
    const turn = sensors.extraTurn();
    try { let p = await cam.takePhoto(); if (p && turn) p = await turnJpeg(p, turn, Date.now()); if (p) c = await canvasFromBlob(p); } catch (e) { c = null; }
    try { if (!c) c = cam.captureCanvas(turn); } catch (e) { toast((e && e.message) || '찍지 못했어요'); return; }
    await scanAndSave(c);
    return;
  }
  camBusy = true;
  const btn = $('#camShutter');
  btn.classList.add('working');
  try {
    if (Date.now() - (cam.startedAt || 0) < 1000) toast('카메라가 밝기를 맞추는 중이에요', 1200);
    const r = await cam.capture(sensors.extraTurn());
    try { cam.video.animate([{ opacity: 0.25 }, { opacity: 1 }], { duration: 200 }); } catch (e) { /* no animation */ }
    await onCaptured({ ...r, kind: 'photo', lens: cam.lens });
  } catch (e) { toast((e && e.message) || '찍지 못했어요'); }
  finally { camBusy = false; btn.classList.remove('working'); }
}

async function shootNative(kind) {
  if (!sensors.asked) sensors.requestPermission();
  cam.stop();
  const f = await nativeCapture(kind);
  if (!f) { startCamera(); return; }
  const isVideo = kind === 'video' || /^video\//.test(f.type);
  if (S.scan && !isVideo) {
    const b = busy('사진을 불러오는 중…');
    let c = null;
    try { c = await canvasFromBlob(f); } catch (e) { toast('사진을 읽지 못했어요'); } finally { b.done(); }
    if (c) await scanAndSave(c);
    startCamera();
    return;
  }
  const b = busy(isVideo ? '영상을 불러오는 중…' : '사진을 불러오는 중…');
  let t = { thumb: null, w: 0, h: 0 };
  try { t = isVideo ? await videoThumb(f) : await imageThumb(f); } catch (e) { /* keep going without a thumbnail */ }
  finally { b.done(); }
  await onCaptured({
    blob: f, thumb: t.thumb, w: t.w, h: t.h, mime: f.type || (isVideo ? 'video/quicktime' : 'image/jpeg'),
    kind: isVideo ? 'video' : 'photo', lens: 'native',
  });
  if ($('#sheet').hidden) startCamera();
}

function newRecord(media, ts, extra = {}) {
  return {
    id: uid('p'), kind: media.kind, mime: media.mime, ts, day: dayOf(ts),
    floor: S.settings.capFloor, pin: null, members: [], room: null, grid: '', noMember: false, fan: null,
    heading: null, pitch: null, lens: media.lens || '1x', ...(media.src ? { src: media.src } : {}),
    tbm: false, issue: null, fixOf: null, memo: '', w: media.w || 0, h: media.h || 0, size: media.blob.size || 0, draft: false,
    ...extra,
  };
}

// a new photo is stored right away (as a draft), so nothing is lost if the app is closed mid-way
async function onCaptured(media) {
  const snap = sensors.snapshot();
  const ts = Date.now();
  if (media.kind === 'photo') media = { ...media, blob: await outBlob({ kind: 'photo', ts, w: media.w, h: media.h }, media.blob) };
  if (S.mode === 'tbm') {
    const it = newRecord(media, ts, { tbm: true, tbmLabel: S.tbmLabel || tbmLabels()[0], floor: null, heading: snap.heading, pitch: snap.pitch });
    try { await putItem(it, media.blob, media.thumb); }
    catch (e) { alertBox('저장하지 못했어요', (e && e.message) || '저장 공간이 부족할 수 있어요.'); return; }
    S.tbmCount++;
    renderCamBanner();
    renderCamLast();
    toast(`TBM ${it.tbmLabel} 저장 · ${nameOf(it)}`);
    return;
  }
  if (S.mode === 'target' && S.target) {
    const it = newRecord(media, ts, { ...targetFields(S.target), heading: snap.heading, pitch: snap.pitch });
    try { await putItem(it, media.blob, media.thumb); }
    catch (e) { alertBox('저장하지 못했어요', (e && e.message) || '저장 공간이 부족할 수 있어요.'); return; }
    S.targetCount++;
    renderCamBanner();
    renderCamLast();
    toast(`${S.target.mark} 사진 저장 (${S.targetCount}장)`);
    return;
  }
  const it = newRecord(media, ts, { heading: snap.heading, pitch: snap.pitch, draft: true });
  const draftP = putItem(it, media.blob, media.thumb);
  draftP.catch(() => {});
  openSheet({ mode: S.mode === 'fix' ? 'fix' : 'new', item: it, draftP, media });
}

// video: recorded in the app (sharp); the phone camera only when the app camera is off or cannot record
const REC = { timer: 0, turn: 0, lens: '1x', photos: [] };
const mmss = (ms) => { const s = Math.floor(ms / 1000); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
function renderRec() {
  const on = cam.recording, b = $('#camVideoBtn'), n = $('#camNative');
  b.textContent = on ? `■ 끝내기 ${mmss(cam.recMs)}` : '영상';
  b.classList.toggle('rec', on);
  // while recording: the shutter takes a photo from the video, the left key pauses and goes on
  n.textContent = on ? (cam.paused ? '● 이어 찍기' : 'Ⅱ 일시정지') : '기본 카메라';
  n.hidden = on && !cam.canPause;
  n.classList.toggle('paused', on && cam.paused);
}
function togglePause() {
  if (!cam.recording) return;
  if (cam.paused) cam.resumeRecording(); else cam.pauseRecording();
  renderRec();
}
// a photo while recording: a frame of the video (1080p), saved at once; it gets the video's location afterwards
async function recPhoto() {
  if (camBusy) return;
  camBusy = true;
  try {
    const c = cam.captureCanvas(sensors.extraTurn());
    const w = c.width, h = c.height, raw = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.92));
    c.width = c.height = 1;
    if (!raw) throw new Error('찍지 못했어요');
    const ts = Date.now(), snap = sensors.snapshot(), t = await imageThumb(raw);
    const blob = await outBlob({ kind: 'photo', ts, w, h }, raw);
    const extra = S.mode === 'tbm' ? { tbm: true, tbmLabel: S.tbmLabel || tbmLabels()[0], floor: null } : S.mode === 'target' && S.target ? targetFields(S.target) : {};
    const it = newRecord({ blob, kind: 'photo', mime: 'image/jpeg', lens: cam.lens, w, h }, ts, { ...extra, heading: snap.heading, pitch: snap.pitch });
    await putItem(it, blob, t.thumb);
    if (!extra.tbm && !extra.pin) REC.photos.push(it.id);
    try { cam.video.animate([{ opacity: 0.4 }, { opacity: 1 }], { duration: 160 }); } catch (e) { /* no animation */ }
    renderCamLast();
    toast('영상 찍는 중 사진 저장');
  } catch (e) { toast((e && e.message) || '찍지 못했어요'); }
  finally { camBusy = false; }
}
async function toggleRecord() {
  if (cam.recording) { await finishRecording(); return; }
  if (S.settings.capture === 'native' || !cam.active || typeof MediaRecorder !== 'function') { shootNative('video'); return; }
  if (camBusy) return;
  if (!sensors.asked) sensors.requestPermission();
  await sensors.ready();
  try { await cam.startRecording(); }
  catch (e) { toast((e && e.message) || '녹화를 시작하지 못했어요'); return; }
  REC.turn = sensors.extraTurn();
  REC.lens = cam.lens;
  REC.photos = [];
  renderRec();
  REC.timer = setInterval(renderRec, 500);
}
async function finishRecording() {
  clearInterval(REC.timer);
  const b = busy('영상을 저장하는 중…');
  let blob = null, t = { thumb: null, w: 0, h: 0 };
  try {
    blob = await cam.stopRecording();
    if (blob && REC.turn) blob = await turnMovie(blob, REC.turn);
    if (blob) t = await videoThumb(blob);
  } catch (e) { /* told below */ } finally { b.done(); renderRec(); }
  if (!blob) { toast('영상을 저장하지 못했어요'); return; }
  await onCaptured({ blob, thumb: t.thumb, w: t.w, h: t.h, mime: blob.type || 'video/mp4', kind: 'video', lens: REC.lens, withPhotos: REC.photos.splice(0) });
}

// 사진대지: chosen photos, two a page, each with its 위치도 and 일시·위치·부재·내용·비고, 세로 or 가로,
// as an Excel workbook to fill in (공사명·작성일 typed once) or a PDF to send as it is
function ledgerFields(it) {
  const d = new Date(it.ts), p2 = (n) => String(n).padStart(2, '0');
  const where = it.tbm ? 'TBM' : it.doc ? '문서' : seriesOf(it) ? seriesOf(it).base
    : [floorLabel(it.floor), it.room ? it.room.name : '', it.grid].filter(Boolean).join(' · ') || '-';
  const member = it.tbm || it.doc ? '-' : it.noMember ? (it.area ? '범위 표시' : '-') : memberText(it) || '-';
  const note = [it.issue ? issueText(it) : '', it.fixOf ? '조치 후 사진' : ''].filter(Boolean).join(' · ');
  return {
    time: `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${timeOf(it.ts)}`, where, member, memo: it.memo || '', note,
    noteColor: it.issue ? (it.issue.status === 'open' ? 'E3000F' : '1FA463') : null,
  };
}
// a picture fitted into w x h px (at 2x for print), upright, as a JPEG
async function fitJpeg(src, w, h, q = 0.86) {
  const sw = src.naturalWidth || src.width, sh = src.naturalHeight || src.height, k = Math.min(1, (w * 2) / sw, (h * 2) / sh);
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(sw * k)); c.height = Math.max(1, Math.round(sh * k));
  const g = c.getContext('2d', { alpha: false });
  g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
  g.imageSmoothingQuality = 'high';
  g.drawImage(src, 0, 0, c.width, c.height);
  const blob = await canvasBlob(c, 'image/jpeg', q);
  const out = { blob, w: c.width, h: c.height };
  c.width = c.height = 1;
  return out;
}
async function makeReport(list) {
  list = list.filter((i) => i && i.kind === 'photo' && !i.draft).sort((a, b) => a.ts - b.ts);
  if (!list.length) { toast('사진을 골라 주세요 (영상은 빠져요)'); return; }
  const set = S.settings;
  let layout = set.ledgerLayout === 'landscape' ? 'landscape' : 'portrait', kind = set.ledgerKind === 'pdf' ? 'pdf' : 'xlsx';
  const go = await openDialog((box, close) => {
    const t = el('input', { value: set.ledgerTitle || '', placeholder: '공사명 (비워 두면 엑셀에서 적어요)', 'aria-label': '공사명' });
    const seg = (opts, get, put) => {
      const bs = opts.map(([v, l]) => el('button', { 'aria-pressed': String(get() === v), onclick: () => { put(v); bs.forEach((x, i) => x.setAttribute('aria-pressed', String(opts[i][0] === get()))); } }, l));
      return el('div', { class: 'seg' }, ...bs);
    };
    box.append(el('h3', {}, `사진대지 · 사진 ${list.length}장`),
      el('p', {}, `한 쪽에 사진 2장, 사진마다 위치도와 일시·위치·부재·내용·비고가 들어가요. ${Math.ceil(list.length / 2)}쪽이에요.`),
      seg([['portrait', '세로'], ['landscape', '가로']], () => layout, (v) => { layout = v; }),
      seg([['xlsx', '엑셀 (고쳐 쓰기)'], ['pdf', 'PDF (바로 보내기)']], () => kind, (v) => { kind = v; }),
      t,
      el('div', { class: 'd-actions' }, el('button', { class: 'btn', onclick: () => close(false) }, '닫기'),
        el('button', { class: 'btn primary', onclick: () => { set.ledgerTitle = t.value.trim(); close(true); } }, '만들기')));
  });
  if (!go) return;
  set.ledgerLayout = layout; set.ledgerKind = kind;
  saveSettings();
  const b = busy('사진대지 만드는 중…');
  try {
    const slots = ledgerSlots(layout), entries = [];
    for (const it of list) {
      b.set(`사진 준비하는 중… ${entries.length + 1}/${list.length}`);
      const f = await db.get('files', it.id).catch(() => null);
      if (!f || !f.blob) continue;
      let photo = null;
      const url = URL.createObjectURL(f.blob);
      try {
        const im = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = url; });
        photo = await fitJpeg(im, slots.photo[0], slots.photo[1]);
      } catch (e) { photo = null; } finally { URL.revokeObjectURL(url); }
      let map = null;
      if (it.pin && !it.tbm && !it.doc) {
        try {
          const [mw, mh] = slots.map, c = await placeCanvas(it, Math.round(mw * 2), Math.round(mh * 2), { key: false, minW: 110, mark: 0.9 });
          if (c) { map = { blob: await canvasBlob(c, 'image/jpeg', 0.86), w: c.width, h: c.height }; c.width = c.height = 1; }
        } catch (e) { console.warn('위치도', e && e.stack || e); }
      }
      entries.push({ photo, map, fields: ledgerFields(it), noMap: it.tbm ? '위치 없음 (TBM)' : it.doc ? '위치 없음 (문서)' : '위치 없음' });
    }
    const d = new Date(), p2 = (n) => String(n).padStart(2, '0');
    const opts = { title: set.ledgerTitle || '', date: `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}` };
    const pages = Math.ceil(entries.length / 2), base = `사진대지_${yymmdd(list[0].day)}_${layout === 'landscape' ? '가로' : '세로'}`;
    let file, name;
    if (kind === 'xlsx') {
      b.set('엑셀 만드는 중…');
      file = await ledgerXlsx(layout, entries, opts);
      name = base + '.xlsx';
    } else {
      file = await ledgerPdf(layout, entries, opts, (i, n) => b.set(`PDF 만드는 중… ${i}/${n}쪽`));
      name = base + '.pdf';
    }
    b.done();
    await offerFile(file, name, '사진대지 준비 완료', `${pages}쪽 · ${fmtBytes(file.size)}\n` +
      (kind === 'xlsx' ? '엑셀에서 공사명·작성일을 1쪽에 적으면 다른 쪽에도 같이 들어가요. 내용·비고 칸은 고쳐 써도 돼요.' : '"파일에 저장"하거나 메신저·메일로 보내세요.'));
  } catch (e) {
    b.done();
    alertBox('사진대지를 만들지 못했어요', (e && e.message) || String(e));
  }
}

// document scan: the page is found, flattened and cleaned, then kept without a drawing location (날짜_문서_번호)
function renderCamScan() {
  const b = $('#camScan');
  b.setAttribute('aria-pressed', String(S.scan));
  b.textContent = S.scan ? '문서 스캔 켬' : '문서 스캔';
}
// scan mode: the page outline drawn live on the viewfinder, found the same way as after the shot
let scanLive = 0;
function scanLoop() {
  clearInterval(scanLive);
  scanLive = 0;
  const ov = $('#camScanOv');
  const g = ov.getContext('2d');
  const clear = () => { g.setTransform(1, 0, 0, 1, 0, 0); g.clearRect(0, 0, ov.width, ov.height); };
  clear();
  if (!S.scan || S.tab !== 'camera') return;
  const small = document.createElement('canvas');
  const sg = small.getContext('2d', { willReadFrequently: true });
  scanLive = setInterval(() => {
    if (!S.scan || S.tab !== 'camera') { scanLoop(); return; }
    const v = cam.video;
    if (!cam.active || !v.videoWidth || document.hidden) return;
    const z = cam.crop || 1, vw = v.videoWidth, vh = v.videoHeight, sw = vw / z, sh = vh / z, k = 160 / Math.max(sw, sh);
    small.width = Math.round(sw * k);
    small.height = Math.round(sh * k);
    sg.drawImage(v, (vw - sw) / 2, (vh - sh) / 2, sw, sh, 0, 0, small.width, small.height);
    const q = findPaper(sg.getImageData(0, 0, small.width, small.height).data, small.width, small.height);
    const W = ov.clientWidth, H = ov.clientHeight, dpr = window.devicePixelRatio || 1;
    if (ov.width !== Math.round(W * dpr) || ov.height !== Math.round(H * dpr)) { ov.width = Math.round(W * dpr); ov.height = Math.round(H * dpr); }
    clear();
    ov.dataset.found = q ? '1' : '';
    if (!q) return;
    const s = Math.min(W / vw, H / vh), ox = (W - vw * s) / 2, oy = (H - vh * s) / 2;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.beginPath();
    q.forEach(([x, y], i) => { const X = ox + x * vw * s, Y = oy + y * vh * s; if (i) g.lineTo(X, Y); else g.moveTo(X, Y); });
    g.closePath();
    g.fillStyle = 'rgba(255,90,31,0.16)';
    g.fill();
    g.lineWidth = 3;
    g.strokeStyle = '#FF5A1F';
    g.stroke();
  }, 350);
}
async function scanAndSave(c) {
  const r = await openScan(c);
  c.width = c.height = 1;
  if (!r) return;
  const ts = Date.now();
  const media = { ...r, kind: 'photo', lens: 'scan', blob: await outBlob({ kind: 'photo', ts, w: r.w, h: r.h }, r.blob) };
  const it = newRecord(media, ts, { doc: true, floor: null });
  try { await putItem(it, media.blob, media.thumb); }
  catch (e) { alertBox('저장하지 못했어요', (e && e.message) || '저장 공간이 부족할 수 있어요.'); return; }
  renderCamLast();
  toast(`문서 저장 · ${nameOf(it)}`);
}

function startTbm() {
  S.mode = 'tbm';
  S.fixOf = null;
  S.tbmCount = vis().filter((i) => i.tbm && i.day === today()).length;
  showTab('camera');
}
function endTbm() {
  S.mode = 'normal';
  renderCamBanner();
  S.day = today();
  showTab('days');
}
function startFix(it) {
  S.mode = 'fix';
  S.fixOf = it.id;
  closeViewer();
  showTab('camera');
  toast('조치한 뒤의 모습을 찍으세요');
}
function cancelFix() { S.mode = 'normal'; S.fixOf = null; renderCamBanner(); }

async function chooseFloor(cur) {
  return choose('층 고르기', S.floors.map((f) => ({ label: floorShort(f.key), value: f.key, desc: `${f.label} · ${f.sheet}`, current: f.key === cur })));
}

// ================================================================ sharing
// Photos are kept in the app and shared later, several at once. iOS opens the share sheet
// (이미지 저장 / 파일에 저장 / 메신저 …) only from a tap, so files are prepared first and handed over from a button.
// Every file leaves the app with its shooting date and time written inside (EXIF in a JPEG, the movie header in a video).
async function outBlob(it, blob) {
  try {
    if (it.kind === 'photo') return await withExif(blob, it.ts, it.w, it.h);
    if (it.kind === 'video') return await withMovieTime(blob, it.ts);
  } catch (e) { /* the file as it is */ }
  return blob;
}
// what a share hands over: the memo drawn on the picture (unless it is turned off) and the date inside the file
async function shareBlob(it, blob) {
  if (it.kind === 'photo' && photoText(it) && !it.memoOff) {
    try { blob = await burnMemo(blob, photoText(it), await ensureMemoPos(it)); } catch (e) { /* the photo without the memo */ }
  }
  return outBlob(it, blob);
}
// files (and, if given, a message) to the share sheet. No title: messengers post a title as a message of its own.
function shareFiles(list, text = '') {
  try {
    const files = list.map((x) => new File([x.blob], String(x.name).normalize('NFC'), { type: x.mime || x.blob.type || 'image/jpeg', lastModified: x.ts || Date.now() }));
    const data = { ...(files.length ? { files } : {}), ...(text ? { text } : {}) };
    if (!navigator.share || (files.length && (!navigator.canShare || !navigator.canShare({ files })))) return Promise.resolve('unsupported');
    return navigator.share(data).then(() => 'shared', (e) => (e && e.name === 'AbortError' ? 'cancelled' : 'failed'));
  } catch (e) {
    return Promise.resolve('failed');
  }
}
// Gmail takes 25 MB of attachments in one mail: sets of files that each stay under it, in order
const MAIL_MAX = 24 * 1024 * 1024, MAIL_HARD = 25 * 1024 * 1024;
function splitBySize(files, max = MAIL_MAX) {
  const parts = [];
  let cur = [], sum = 0;
  for (const f of files) {
    if (cur.length && sum + f.blob.size > max) { parts.push(cur); cur = []; sum = 0; }
    cur.push(f);
    sum += f.blob.size;
  }
  if (cur.length) parts.push(cur);
  return parts;
}
// a photo made smaller (long side, JPEG quality), upright, with its time kept; anything else as it is
async function shrinkPhoto(x, side, q) {
  if (!/jpe?g/i.test(x.mime || x.blob.type || '')) return x.blob;
  const url = URL.createObjectURL(x.blob);
  try {
    const im = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = url; });
    const k = Math.min(1, side / Math.max(im.naturalWidth, im.naturalHeight));
    const c = document.createElement('canvas');
    c.width = Math.round(im.naturalWidth * k); c.height = Math.round(im.naturalHeight * k);
    c.getContext('2d', { alpha: false }).drawImage(im, 0, 0, c.width, c.height);
    const b = await new Promise((res) => c.toBlob(res, 'image/jpeg', q));
    if (!b || b.size >= x.blob.size) return x.blob;
    return await withExif(b, x.ts, c.width, c.height).catch(() => b);
  } catch (e) {
    return x.blob;
  } finally {
    URL.revokeObjectURL(url);
  }
}
// the whole set under one mail (25 MB): photos are made smaller step by step until it fits
const FIT_STEPS = [[3200, 0.86], [2560, 0.84], [2048, 0.82], [1600, 0.8], [1280, 0.76], [1024, 0.72]];
async function fitOneMail(out, onStep = () => {}) {
  const total = (a) => a.reduce((t, x) => t + x.blob.size, 0);
  if (total(out) <= MAIL_MAX) return { out, side: 0 };
  let cur = out, side = 0;
  for (const [s, q] of FIT_STEPS) {
    onStep(s);
    cur = [];
    for (const x of out) cur.push({ ...x, blob: await shrinkPhoto(x, s, q) });
    side = s;
    if (total(cur) <= MAIL_MAX) break;
  }
  return { out: cur, side, over: total(cur) > MAIL_MAX };
}
const mailSeg = (after) => {
  const bs = [['한 번에', false], ['메일용 25MB씩', true]].map(([l, v]) => el('button', {
    'aria-pressed': String(!!S.settings.mailFit === v),
    onclick: () => { if (!!S.settings.mailFit === v) return; S.settings.mailFit = v; saveSettings(); bs.forEach((b, i) => b.setAttribute('aria-pressed', String(!!i === v))); after(); },
  }, l));
  return el('div', { class: 'seg' }, ...bs);
};
// ---------------------------------------------------------------- to the office PC
// One tap from the day page: the photos not yet sent to the PC, prepared like a share (memo and place written on,
// shooting time inside, names), then the share sheet — LocalSend (same Wi-Fi, nothing leaves the site) or the
// company messenger. ZIP keeps Korean names whole on Windows and stops messengers from shrinking the photos.
const unsentPC = (day) => vis().filter((i) => !i.draft && !S.pc.has(i.id) && (!day || i.day === day)).sort((a, b) => a.ts - b.ts);
function renderPCBar(day) {
  const n = unsentPC(day).length, btn = $('#dPC');
  btn.hidden = !n;
  btn.textContent = `PC로 보내기 · 안 보낸 ${n}${n ? '장' : ''}`;
}
async function markPC(ids) {
  for (const id of ids) { S.pc.add(id); S.shared.add(id); }
  await db.kvSet('toPC', [...S.pc]).catch(() => {});
  await db.kvSet('inPhotos', [...S.shared]).catch(() => {});
  renderCurrent();
}
// one dialog for sending a set of photos: as photos or as one ZIP, prepared like a share, then the share sheet
// oneMail: never split; photos are made smaller until the set fits one mail (TBM)
function sendDialog({ title, ranges, zipBase, fmtKey, csvList = false, hint, onSent, sentText, oneMail = false }) {
  let range = ranges[0].key, fmt = S.settings[fmtKey] === 'zip' ? 'zip' : 'files', ready = null, run = 0, sentN = 0;
  const gone = new Set(); // sent from this dialog already
  const listOf = () => ranges.find((r) => r.key === range).list.filter((i) => !gone.has(i.id));
  return openDialog((box, close) => {
    const info = el('p', { class: 'pre' }, '');
    const go = el('button', { class: 'btn primary', disabled: true }, '보내기');
    const seg = (opts, get, set) => {
      const bs = opts.map(([l, v]) => el('button', { 'aria-pressed': String(get() === v), onclick: () => { if (get() === v) return; set(v); bs.forEach((b, i) => b.setAttribute('aria-pressed', String(opts[i][1] === v))); prep(); } }, l));
      return el('div', { class: 'seg' }, ...bs);
    };
    const show = () => {
      const ps = ready.parts, n = ps.length - ready.at, size = ps.slice(ready.at).reduce((t, q) => t + q.files.reduce((u, x) => u + x.blob.size, 0), 0);
      const count = ps.slice(ready.at).reduce((t, q) => t + q.ids.length, 0);
      go.textContent = ps.length > 1 ? `보내기 ${ready.at + 1}/${ps.length}` : '보내기';
      info.textContent = `${count}장 · ${fmtBytes(size)} 준비됐어요.` +
        (ps.length > 1 ? `\n메일 한 통에 25MB까지라 ${ps.length}번으로 나눴어요.${ready.at ? ` ${ready.at}번 보냈고 ${n}번 남았어요.` : ''}` : '') +
        (ready.big ? `\n25MB보다 큰 파일 ${ready.big}개는 메일로 못 가요.` : '') +
        (ready.fit && ready.fit.side ? `\n메일 한 통(25MB)에 들어가게 사진을 긴 쪽 ${ready.fit.side}px로 줄였어요.` : '') +
        (ready.fit && ready.fit.over ? '\n영상 때문에 25MB를 넘어요. 영상은 따로 보내 주세요.' : '') + `\n${hint}`;
      go.disabled = false;
    };
    const prep = async () => {
      const my = ++run, list = listOf();
      go.disabled = true;
      go.textContent = '보내기';
      ready = null;
      if (!list.length) { info.textContent = '보낼 사진이 없어요.'; return; }
      const names = uniqueNames(list), multi = new Set(list.map((i) => i.day)).size > 1, out = [];
      for (const it of list) {
        const f = await db.get('files', it.id).catch(() => null);
        if (my !== run) return;
        if (f && f.blob) out.push({ id: it.id, blob: await shareBlob(it, f.blob), name: names.get(it.id), mime: it.mime, ts: it.ts, day: it.day });
        info.textContent = `준비하는 중… ${out.length}/${list.length}`;
      }
      if (my !== run) return;
      let fit = null;
      if (oneMail) {
        fit = await fitOneMail(out, (s) => { info.textContent = `메일 한 통에 맞게 줄이는 중… (긴 쪽 ${s}px)`; });
        if (my !== run) return;
        out.splice(0, out.length, ...fit.out);
      }
      const mail = !oneMail && !!S.settings.mailFit, groups = mail ? splitBySize(out) : [out], parts = [];
      const stamp = `${yymmdd(list[0].day)}_${timeOf(Date.now()).replace(':', '')}`;
      for (let k = 0; k < groups.length; k++) {
        const g = groups[k];
        let files = g;
        if (fmt === 'zip') {
          const entries = g.map((x) => ({ name: (multi ? yymmdd(x.day) + '/' : '') + x.name, blob: x.blob, date: new Date(x.ts) }));
          if (csvList) {
            const rows = [CSV_HEAD], fileOf = (id) => names.get(id) || '';
            for (const x of g) rows.push(csvRow(S.byId.get(x.id), x.name, fileOf));
            entries.push({ name: '사진목록.csv', text: csv(rows) });
          }
          const zip = await makeZip(entries, null, { windows: true });
          if (my !== run) return;
          files = [{ blob: zip, name: `${zipBase}_${stamp}${groups.length > 1 ? '_' + (k + 1) : ''}.zip`, mime: 'application/zip', ts: Date.now() }];
        }
        parts.push({ files, ids: g.map((x) => x.id) });
      }
      ready = { parts, at: 0, big: mail ? parts.filter((q) => q.files.reduce((t, x) => t + x.blob.size, 0) > MAIL_HARD).length : 0, fit };
      show();
    };
    go.onclick = () => {
      if (!ready) return;
      const r0 = ready, part = r0.parts[r0.at];
      shareFiles(part.files).then(async (r) => {
        if (r === 'unsupported' && part.files.length === 1) r = await shareOrDownload(part.files[0].blob, part.files[0].name, part.files[0].ts);
        if (r === 'shared' || r === 'downloaded') {
          for (const id of part.ids) gone.add(id);
          sentN += part.ids.length;
          await onSent(part.ids);
          if (ready !== r0) return;
          r0.at++;
          if (r0.at >= r0.parts.length) { toast(sentText(sentN)); close(); } else show();
        } else if (r === 'unsupported') toast('여기서는 여러 장 공유가 안 돼요. ZIP 하나로 보내 주세요', 3000);
      });
    };
    box.append(el('h3', {}, title),
      ranges.length > 1 ? seg(ranges.map((r) => [r.label, r.key]), () => range, (v) => { range = v; }) : el('p', { class: 'muted' }, ranges[0].label),
      seg([['사진 그대로', 'files'], ['ZIP 하나로', 'zip']], () => fmt, (v) => { fmt = v; S.settings[fmtKey] = v; saveSettings(); }),
      oneMail ? null : mailSeg(() => prep()),
      info,
      el('p', { class: 'muted' }, 'PC에서 한글 이름이 깨지거나 메신저가 화질을 줄이면 "ZIP 하나로"로 보내세요. 압축을 풀면 이름이 그대로예요.'),
      el('div', { class: 'd-actions' }, el('button', { class: 'btn', onclick: () => { run++; close(); } }, '닫기'), go));
    prep();
  }, { dismiss: false });
}
function sendToPC(day) {
  const d = unsentPC(day), all = unsentPC(null);
  return sendDialog({
    title: 'PC로 보내기', zipBase: 'PC', fmtKey: 'pcFormat', csvList: true,
    ranges: [{ key: 'day', label: `이날 ${d.length}장`, list: d }, { key: 'all', label: `안 보낸 것 전부 ${all.length}장`, list: all }],
    hint: '"보내기" → LocalSend(회사 PC)나 회사 메신저를 고르세요. LocalSend는 PC에서 "빠른 저장"을 켜 두면 바로 저장돼요.',
    onSent: markPC, sentText: (n) => `PC로 ${n}장 보냈어요`,
  });
}
// the day's TBM photos together, in trade order (건축, 건축_2, 안전 …)
function sendTbm(day) {
  const labs = tbmLabels(), rank = (it) => { const k = labs.indexOf(tbmOf(it)); return k < 0 ? labs.length : k; };
  const list = vis().filter((i) => i.tbm && i.day === day && !i.draft).sort((a, b) => rank(a) - rank(b) || a.ts - b.ts);
  const count = labs.map((l) => `${l} ${list.filter((i) => tbmOf(i) === l).length}`).join(' · ');
  return sendDialog({
    title: `TBM 보내기 · ${dayLabel(day)}`, zipBase: 'TBM', fmtKey: 'tbmFormat',
    ranges: [{ key: 'tbm', label: `TBM ${list.length}장 (${count})`, list }],
    hint: '"보내기" → 메일이나 메신저를 고르세요.',
    onSent: markShared, sentText: (n) => `TBM ${n}장 보냈어요`, oneMail: true,
  });
}
async function markShared(ids) {
  for (const id of ids) S.shared.add(id);
  await db.kvSet('inPhotos', [...S.shared]).catch(() => {});
  renderCurrent();
}
function uniqueNames(list) {
  const used = new Set(), out = new Map();
  for (const it of list) {
    const base = names().get(it.id) || it.id, ext = extOf(it);
    let fn = `${base}.${ext}`, n = 2;
    while (used.has(fn)) fn = `${base}_${n++}.${ext}`;
    used.add(fn);
    out.set(it.id, fn);
  }
  return out;
}
const shareBatch = (list) => shareSet(list);

// ================================================================ location sheet (after the shutter)
const C = { open: false };

function openSheet({ mode, item, draftP = null, media = null }) {
  Object.assign(C, {
    open: true, mode, item, draftP, media, saving: false,
    floor: item.floor || S.settings.capFloor,
    pin: null, members: [], noMember: false, manualDir: null, area: null, areaMode: false, step: 'pin', ghost: null, walked: null,
    issue: !!item.issue, memo: item.memo || '', ready: null,
  });
  if (mode === 'edit') {
    Object.assign(C, setupOf(item), { ghost: null });
    C.floor = item.floor || S.settings.capFloor;
    C.step = C.pin ? 'member' : 'pin';
  } else if (mode === 'fix') {
    const o = S.byId.get(S.fixOf);
    if (o && o.pin) { C.floor = o.floor; C.ghost = setupOf(o); }
  } else {
    // "그대로" (the last photo's spot) only when you have not walked away: steps counted since that photo,
    // or, without the motion sensor, only within 20 minutes
    const L = S.lastSetup;
    C.walked = L && L.session === sensors.session && L.steps != null && sensors.motionSeen ? sensors.steps - L.steps : null;
    const stayed = L && (C.walked != null ? C.walked < 6 : item.ts - L.ts < 20 * 60e3);
    if (L && stayed && L.floor === C.floor && L.day === item.day && item.ts - L.ts < 2 * 3600e3) C.ghost = { ...L, members: L.members.map((m) => ({ ...m })) };
  }
  const img = $('#shThumb');
  if (C.ownThumb && C.thumbUrl) URL.revokeObjectURL(C.thumbUrl);
  C.ownThumb = !!(media && media.thumb);
  C.thumbUrl = C.ownThumb ? URL.createObjectURL(media.thumb) : '';
  img.removeAttribute('src');
  img.hidden = true; // shown once it has loaded, so an unreadable one never shows the blue "?"
  img.onload = () => { img.hidden = false; };
  img.onerror = () => { img.hidden = true; };
  if (C.thumbUrl) img.src = C.thumbUrl;
  else thumbUrl(item.id).then((u) => { if (u && C.item === item) img.src = u; });
  $('#sheet').hidden = false;
  renderSheet();
  C.ready = usePlan(sheetCtx(mode !== 'new'));
}

function sheetCtx(focus) {
  const st = C.ghost || C;
  return {
    name: 'sheet', host: $('#shPlan'), floor: C.floor, onTap: onSheetTap,
    onPress: onSheetPress, onHold: onSheetHold, onDragStart: onSheetDragStart, onDrag: onSheetDrag, onDragEnd: onSheetDragEnd, onBox: onSheetBox,
    drawStatic: drawSheetStatic, drawDynamic: drawSheetDynamic, focus: focus && st.pin ? st.pin : null,
  };
}
function adoptGhost() {
  if (!C.ghost) return;
  const g = C.ghost;
  Object.assign(C, { pin: [...g.pin], members: g.members.map((m) => ({ ...m })), noMember: g.noMember, manualDir: g.manualDir, area: g.area ? [...g.area] : null, areaMode: !!g.areaMode, ghost: null, step: 'member' });
}
function onSheetTap(p) {
  if (!C.open || !PV.floor || PV.floor.key !== C.floor) return;
  if (C.ghost) Object.assign(C, { ghost: null, pin: null, members: [], manualDir: null, area: null, step: 'pin' });
  if (!C.pin || C.step === 'pin') {
    C.pin = [r2(p[0]), r2(p[1])];
    C.step = 'member';
  } else if (C.areaMode) {
    // a tap inside the box clears it; drawing is a drag
    if (C.area && p[0] >= C.area[0] && p[0] <= C.area[2] && p[1] >= C.area[1] && p[1] <= C.area[3]) C.area = null;
    else toast('찍은 곳을 손가락으로 끌어서 네모로 그려요', 2200);
  } else if (C.noMember) {
    C.manualDir = r3(Math.atan2(p[1] - C.pin[1], p[0] - C.pin[0]));
  } else {
    const m = PV.hitMember(p);
    if (m) {
      const k = C.members.findIndex((r) => r.id === m.id);
      if (k >= 0) C.members.splice(k, 1);
      else C.members.push({ id: m.id, mark: m.mark || '', type: m.type, at: [r2(p[0]), r2(p[1])], c: centroid(m.pts).map(r2) });
    } else {
      const tol = 16 * PV.ptPerPx(), sp = PV.slabAt(p);
      const k = C.members.findIndex((r) => r.id === 'slab' && (sp ? PV.slabAt(r.at) === sp : Math.hypot(r.at[0] - p[0], r.at[1] - p[1]) < tol));
      if (k >= 0) C.members.splice(k, 1);
      else {
        const s = sp || PV.nearestSlab(p);
        C.members.push({ id: 'slab', mark: s ? s.mark : '', type: '슬래브', at: [r2(p[0]), r2(p[1])] });
      }
    }
  }
  renderSheet();
  PV.refresh();
}
// Press and hold drops the pin under the finger and it follows until the finger lifts.
// The pin itself can be grabbed and dragged at any time; a quick swipe elsewhere still moves the drawing.
function onSheetPress(p) {
  if (!C.open || !PV.floor || PV.floor.key !== C.floor) return null;
  const st = C.ghost || C;
  if (st.pin && Math.hypot(p[0] - st.pin[0], p[1] - st.pin[1]) < 24 * PV.ptPerPx()) return { mode: 'grab', offset: [st.pin[0] - p[0], st.pin[1] - p[1]] };
  if (C.ghost || !C.pin || C.step === 'pin') return { mode: 'hold' };
  if (C.areaMode) return { mode: 'draw' };
  return null;
}
// 범위: the finger draws the photographed box (too small a box is ignored)
// a one-finger drag in 범위 draws the box; a second finger (or the phone taking the touch) calls it off
let boxWas; // the box from before this drag
function onSheetBox(p0, p, done) {
  if (!C.open) return;
  if (boxWas === undefined) boxWas = C.area;
  if (!p0) C.area = boxWas;
  else {
    const a = [r2(Math.min(p0[0], p[0])), r2(Math.min(p0[1], p[1])), r2(Math.max(p0[0], p[0])), r2(Math.max(p0[1], p[1]))];
    const big = (a[2] - a[0]) / PV.ptPerPx() > 14 || (a[3] - a[1]) / PV.ptPerPx() > 14;
    C.area = big ? a : boxWas;
  }
  if (done) { boxWas = undefined; renderSheet(); }
  PV.refresh();
}
function onSheetHold(p) {
  if (!C.open) return false;
  if (C.ghost) Object.assign(C, { ghost: null, pin: null, members: [], manualDir: null, area: null, step: 'pin' });
  C.pin = [r2(p[0]), r2(p[1])];
  C.dragging = true;
  renderSheet();
  PV.refresh();
  return true;
}
function onSheetDragStart() {
  if (C.ghost) adoptGhost();
  C.dragging = true;
  renderSheet();
}
let dragFrame = 0;
function onSheetDrag(p) {
  if (!C.open) return;
  C.pin = [r2(p[0]), r2(p[1])];
  PV.refresh();
  if (!dragFrame) dragFrame = requestAnimationFrame(() => { dragFrame = 0; if (C.open) renderSheetInfo(); });
}
function onSheetDragEnd() {
  C.dragging = false;
  if (!C.open) return;
  if (C.step === 'pin') C.step = 'member';
  renderSheet();
  PV.refresh();
}
function drawSheetStatic(g) {
  const fl = PV.floor;
  if (!C.open || !fl || fl.key !== C.floor) return;
  const st = C.ghost || C, ghost = !!C.ghost;
  const fan = computeFan(st, C.item);
  if (fan) svg('path', { d: fanD(fl, st.pin, fan), class: ghost ? 'fan ghost' : 'fan' }, g);
  if (!st.noMember) {
    for (const r of st.members) {
      const m = memberOf(fl, r);
      if (m) svg('polygon', { points: ptsAttr(m.pts), class: ghost ? 'm-ghost' : 'm-sel' }, g);
    }
  }
}
// the photographed box (orange) and, when it lies beyond the fan, a dashed line of sight to it;
// drawn with the pin, in screen pixels (px = plan points per pixel), so they read at any zoom
function drawTarget(g, st, ghost, px) {
  if (st.area) {
    const a = st.area;
    svg('rect', { x: a[0], y: a[1], width: a[2] - a[0], height: a[3] - a[1], class: ghost ? 'area ghost' : 'area', 'stroke-width': 2 * px, 'stroke-dasharray': ghost ? `${5 * px} ${4 * px}` : null }, g);
  }
  const t = st.pin && aimOf(st);
  if (t && Math.hypot(t[0] - st.pin[0], t[1] - st.pin[1]) > FAN_R) {
    svg('line', { x1: st.pin[0], y1: st.pin[1], x2: t[0], y2: t[1], class: 'sight', 'stroke-width': 2 * px, 'stroke-dasharray': `${6 * px} ${5 * px}` }, g);
  }
}
function drawSheetDynamic(g, px) {
  const fl = PV.floor;
  if (!C.open || !fl || fl.key !== C.floor) return;
  const st = C.ghost || C, ghost = !!C.ghost;
  drawTarget(g, st, ghost, px);
  if (!st.noMember) for (const r of st.members) if (r.id === 'slab') slabMark(g, r.at, px, ghost);
  if (st.pin) pinMark(g, st.pin, px, ghost ? 'pin ghost' : ((C.step === 'pin' && C.pin) || C.dragging ? 'pin moving' : 'pin'));
}
function sheetHint() {
  if (C.dragging) return '손가락을 떼면 그 자리에 핀이 놓여요.';
  if (C.ghost) {
    return C.mode === 'fix'
      ? '이슈 사진과 같은 자리면 "그대로". 다른 자리면 서 있던 곳을 누르세요.'
      : '지난 사진과 같은 자리면 "그대로". 다른 곳이면 서 있던 곳을 누르세요.';
  }
  if (!C.pin && C.walked >= 6) return `지난 사진 뒤로 ${C.walked}걸음쯤 걸었어요. 서 있던 곳을 누르세요.`;
  if (!C.pin) return '서 있던 곳을 누르세요. 누른 채로 움직이면 핀이 따라와요.';
  if (C.step === 'pin') return '옮길 곳을 누르세요. 누른 채로 움직이면 핀이 따라와요.';
  if (C.areaMode) return C.area ? '다시 끌면 새로 그려요. 네모 안을 누르면 지워져요. 두 손가락으로 도면을 움직여요.' : '찍은 곳을 손가락으로 끌어서 네모로 그리세요. 두 손가락으로 도면을 움직여요.';
  if (C.noMember) return '찍은 방향 쪽을 누르세요.' + (C.item.heading != null ? ' 안 누르면 나침반 방향으로 저장돼요.' : '');
  return C.members.length ? '부재를 더 누르거나, 고른 부재를 다시 눌러 빼세요.' : '찍은 부재(기둥·보·벽·슬래브)를 누르세요. 핀은 끌어서 옮길 수 있어요.';
}
function renderSheet() {
  const st = C.ghost || C;
  $('#shFloor').textContent = floorLabel(C.floor) || '층';
  $('#shMem').setAttribute('aria-pressed', String(!st.noMember));
  $('#shArea').setAttribute('aria-pressed', String(!!st.noMember && !!st.areaMode));
  $('#shNoMem').setAttribute('aria-pressed', String(!!st.noMember && !st.areaMode));
  const iss = $('#shIssue');
  iss.hidden = C.mode === 'fix';
  iss.setAttribute('aria-pressed', String(!!C.issue));
  $('#shHint').textContent = sheetHint();
  renderSheetInfo();
  const later = $('#shLater'), move = $('#shMove'), save = $('#shSave');
  later.hidden = C.mode !== 'new';
  $('.sh-bottom').classList.toggle('three', C.mode !== 'new');
  if (C.ghost) { move.textContent = '고치기'; move.disabled = false; move.setAttribute('aria-pressed', 'false'); }
  else { move.textContent = '핀 옮기기'; move.disabled = !C.pin; move.setAttribute('aria-pressed', String(!!C.pin && C.step === 'pin' && !C.dragging)); }
  save.textContent = C.ghost ? '그대로' : '저장';
  save.disabled = !C.ghost && !C.pin;
  $('#shMemo').textContent = C.memo ? '메모 ✓' : '메모';
  const act = C.mode === 'new' || C.mode === 'fix' ? activeSeries() : null, sh = $('#shSeries');
  sh.hidden = !act;
  if (act) {
    const name = numText(act.base, act.next, act.w), on = (C.memo || '').split('\n')[0] === name;
    sh.replaceChildren(el('button', {
      class: 'series-chip', 'aria-pressed': String(on),
      onclick: () => { C.memo = on ? (C.memo || '').split('\n').slice(1).join('\n') : withNumber(C.memo, act.base, act.next, act.w); renderSheet(); },
    }, on ? `✓ ${name}` : `번호 이어서: ${name}`));
  }
}
function renderSheetInfo() {
  const st = C.ghost || C;
  const box = $('#shInfo');
  const line = (k, ...v) => el('div', {}, el('span', { class: 'k' }, k), ...v);
  if (!st.pin) { box.replaceChildren(line('위치', '아직 안 정했어요')); return; }
  const fl = S.floorCache.get(C.floor);
  const at = st.area ? areaMid(st.area) : st.pin; // the photographed box says where, not where you stood
  const room = fl ? PV.roomAt(at, fl) : null;
  const where = [floorLabel(C.floor), room ? room.name : '', fl ? PV.gridOf(at, fl) : ''].filter(Boolean).join(' · ');
  const rows = [line(C.ghost ? '지난 위치' : '위치', where)];
  if (st.noMember && st.areaMode) rows.push(line('범위', st.area ? '그렸어요' : '도면에서 끌어서 그리세요'));
  else if (st.noMember) rows.push(line('부재', '없음 · 방향만 기록'));
  else rows.push(line('부재', ...(st.members.length ? st.members.map((m) => el('span', { class: 'chipm' }, m.mark || m.type)) : ['도면에서 눌러 고르세요'])));
  if (!st.noMember) for (const m of st.members) { const t = memberSpec(C.floor, m); if (t) rows.push(line('배근', `${m.mark} ${t}`)); }
  const fan = computeFan(st, C.item);
  rows.push(line('방향', fan ? `${bearingText(fan.dir)} · ${SRC[fan.src]}` : '없음', C.item.pitch != null ? ` · 기울기 ${pitchText(C.item.pitch)}` : ''));
  box.replaceChildren(...rows);
}

async function finishSheet(later) {
  if (C.saving) return;
  C.saving = true;
  try {
    if (C.ghost && !later) adoptGhost();
    try { await C.ready; } catch (e) { /* drawing is optional for saving */ }
    let stored = true;
    try { await C.draftP; } catch (e) { stored = false; }
    const base = S.byId.get(C.item.id) || C.item;
    const fl = await getFloor(C.floor);
    const rec = { ...base, ...memoPatch(base, C.memo), draft: false, floor: C.floor };
    if (later || !C.pin) {
      Object.assign(rec, { pin: null, members: [], room: null, grid: '', noMember: false, fan: null, area: null });
    } else {
      const area = C.noMember && C.areaMode && C.area ? C.area.map(r2) : null, at = area ? areaMid(area) : C.pin;
      const room = fl ? PV.roomAt(at, fl) : null;
      Object.assign(rec, {
        pin: C.pin, noMember: C.noMember, area,
        members: C.noMember ? [] : C.members.map((m) => ({ ...m })),
        room: room ? { code: room.code || '', name: room.name || '', type: room.type || '' } : null,
        grid: fl ? PV.gridOf(at, fl) : '',
      });
      rec.fan = computeFan(C, rec);
    }
    if (C.mode === 'fix') {
      rec.fixOf = S.fixOf;
      rec.issue = null;
    } else if (C.issue && !rec.issue) rec.issue = { status: 'open' };
    else if (!C.issue && rec.issue) {
      const f = rec.issue.fixId ? S.byId.get(rec.issue.fixId) : null;
      if (f) await putItem({ ...f, fixOf: null });
      rec.issue = null;
    }
    if (!stored && C.media) await putItem(rec, C.media.blob, C.media.thumb);
    else await putItem(rec);
    const mode = C.mode;
    if (mode === 'fix') {
      const o = S.byId.get(S.fixOf);
      if (o) await putItem({ ...o, issue: { status: 'done', fixId: rec.id, fixedDay: rec.day } });
      S.mode = 'normal';
      S.fixOf = null;
    }
    if (C.media && C.media.withPhotos && C.media.withPhotos.length && rec.pin) {
      const loc = { floor: rec.floor, pin: rec.pin.slice(), members: (rec.members || []).map((m) => ({ ...m })), room: rec.room, grid: rec.grid, noMember: rec.noMember, fan: rec.fan, area: rec.area ? rec.area.slice() : null };
      for (const id of C.media.withPhotos) { const p = S.byId.get(id); if (p && !p.pin) await putItem({ ...p, ...loc }); }
    }
    if (mode === 'new' && rec.pin) {
      S.lastSetup = { ...setupOf(rec), steps: sensors.motionSeen ? sensors.steps : null, session: sensors.session };
      db.kvSet('lastSetup', S.lastSetup).catch(() => {});
    }
    if (mode !== 'edit') { S.settings.capFloor = C.floor; saveSettings(); }
    closeSheet();
    if (mode === 'edit') toast('위치를 고쳤어요');
    else toast((mode === 'fix' ? '조치 완료 · ' : rec.pin ? '저장 · ' : '위치 없이 저장 · ') + nameOf(rec), 2400);
    renderCurrent();
  } catch (e) {
    alertBox('저장하지 못했어요', (e && e.message) || String(e));
  } finally { C.saving = false; }
}
function closeSheet() {
  $('#sheet').hidden = true;
  C.open = false;
  if (C.ownThumb && C.thumbUrl) URL.revokeObjectURL(C.thumbUrl);
  C.thumbUrl = '';
  C.ownThumb = false;
  C.media = null;
  restorePlan();
  if (S.tab === 'camera') { renderCamTop(); startCamera(); }
}
async function discardSheet() {
  if (C.mode === 'edit') { closeSheet(); return; }
  if (!(await confirmBox('이 사진을 버릴까요?', '방금 찍은 사진이 지워져요.', '버리기', true))) return;
  try { await C.draftP; } catch (e) { /* nothing stored */ }
  await removeItem(C.item.id);
  closeSheet();
}

// ================================================================ viewer
const V = { item: null, url: '', blob: null, out: null };

async function openViewer(id, { all = false } = {}) {
  const it = S.byId.get(id);
  if (!it) return;
  if ($('#viewer').hidden) V.all = all; // stepping keeps the range it was opened with
  V.item = it;
  $('#viewer').hidden = false;
  $('#viewer .v-scroll').scrollTop = 0;
  await renderViewer(true);
}
async function renderViewer(full) {
  const it = (V.item = S.byId.get(V.item.id) || V.item);
  $('#vTitle').textContent = nameOf(it);
  if (full) {
    if (V.url) URL.revokeObjectURL(V.url);
    V.url = '';
    V.blob = null;
    V.out = null;
    const media = $('#vMedia');
    media.replaceChildren();
    VZ.s = 1; VZ.x = VZ.y = 0; VZ.pts.clear(); VZ.one = VZ.two = null;
    const f = await db.get('files', it.id).catch(() => null);
    if (!V.item || V.item.id !== it.id) return;
    if (f && f.blob) {
      V.blob = f.blob;
      V.url = URL.createObjectURL(f.blob);
      prepOut(it);
      media.append(it.kind === 'video'
        ? el('video', { src: V.url, controls: true, playsinline: true, preload: 'metadata' })
        : el('div', { class: 'v-photo' }, el('img', {
          src: V.url, alt: nameOf(it), draggable: 'false', onload: (e) => fitPhoto(e.target),
          onerror: (e) => e.target.parentNode.replaceWith(el('p', { class: 'empty' }, '사진 파일을 읽지 못했어요')),
        })));
    } else media.append(el('p', { class: 'empty' }, it.offloaded ? `원본은 iCloud Drive의 ${it.offloaded.zip}에 있어요` : '파일을 찾지 못했어요'));
    const list = dayList(it), k = list.findIndex((i) => i.id === it.id);
    if (list.length > 1) media.append(el('span', { class: 'v-pos' }, `${k + 1} / ${list.length}`));
    // a video takes the swipe for its own controls: arrows at the sides instead
    if (it.kind === 'video' && list.length > 1) {
      if (k > 0) media.append(el('button', { class: 'v-step prev', 'aria-label': '이전 사진', onclick: () => viewerStep(-1) }, '‹'));
      if (k < list.length - 1) media.append(el('button', { class: 'v-step next', 'aria-label': '다음 사진', onclick: () => viewerStep(1) }, '›'));
    }
  }
  renderViewerInfo(it);
  renderViewerActions(it);
  const host = $('#vPlan');
  host.hidden = !(it.floor && it.pin);
  if (!host.hidden && $('#sheet').hidden) usePlan(viewerCtx(it));
}
function renderViewerInfo(it) {
  const rows = [];
  const add = (k, ...v) => { if (v.length && v[0] != null && v[0] !== '') rows.push(el('span', { class: 'k' }, k), el('span', { class: 'v' }, ...v)); };
  add('날짜', `${dayLabel(it.day)} ${timeOf(it.ts)}`);
  if (it.offloaded) add('원본', `iCloud Drive · ${it.offloaded.zip} (폰에는 작은 사진)`);
  if (it.tbm) add('구분', 'TBM');
  if (it.doc) add('구분', '문서 스캔');
  if (it.fixOf) add('구분', '조치 후 사진');
  if (!it.tbm && !it.doc) {
    add('층', floorLabel(it.floor));
    add('위치', it.pin ? (it.room ? it.room.name + (it.room.code && it.room.code !== it.room.name ? ` (${it.room.code})` : '') : '실 밖') : '아직 안 정했어요');
    if (it.pin) add('그리드', it.grid);
    add('부재', it.noMember ? (it.area ? '없음 · 범위로 표시' : '없음') : memberText(it) || (it.pin ? '안 고름' : ''));
    // a member photographed then, gone from the drawing put in since (made an opening, taken out): said here only
    const gone = (it.members || []).filter((m) => m.id === 'gone').map((m) => m.mark || m.type);
    if (!it.noMember && gone.length) add('', `${gone.join(' · ')}: 새 도면에는 없는 부재예요 (찍을 때 기록은 그대로)`);
    if (!it.noMember) for (const m of it.members || []) { const t = memberSpec(it.floor, m); if (t) add('배근', `${m.mark} ${t}`); }
    if (it.fan) add('방향', `${bearingText(it.fan.dir)} · ${SRC[it.fan.src] || ''}`);
  }
  if (it.pitch != null) add('기울기', pitchText(it.pitch));
  if (it.issue) add('이슈', el('b', { class: it.issue.status === 'open' ? 'st-open' : 'st-done' }, issueText(it)));
  if (it.memo) add('메모', it.memo);
  add('파일', el('code', {}, nameOf(it)), ' ', [it.w && it.h ? `${it.w}×${it.h}` : '', it.size ? fmtBytes(it.size) : '', LENS[it.lens] || '', S.pc && S.pc.has(it.id) ? 'PC로 보냄' : S.shared.has(it.id) ? '보냄' : ''].filter(Boolean).join(' · '));
  $('#vInfo').replaceChildren(...rows);
}
function renderViewerActions(it) {
  const btn = (label, fn, cls = '') => el('button', { class: 'btn small ' + cls, onclick: fn }, label);
  const A = [];
  const fix = it.issue && it.issue.fixId ? S.byId.get(it.issue.fixId) : null;
  const orig = it.fixOf ? S.byId.get(it.fixOf) : null;
  if (fix || orig) {
    const before = orig || it, after = fix || it;
    A.push(el('div', { class: 'pair' },
      el('button', { class: 'btn small', 'aria-pressed': String(it === before), onclick: () => { if (it !== before) openViewer(before.id); } }, '조치 전'),
      el('button', { class: 'btn small', 'aria-pressed': String(it === after), onclick: () => { if (it !== after) openViewer(after.id); } }, '조치 후')));
  }
  if (!it.tbm && !it.fixOf) {
    if (!it.issue) A.push(btn('이슈로 표시', () => setIssue(it, 'open')));
    else if (it.issue.status === 'open') { A.push(btn('조치 사진 찍기', () => startFix(it), 'primary')); A.push(btn('이슈 해제', () => setIssue(it, null))); }
    else A.push(btn('다시 미조치로', () => setIssue(it, 'reopen')));
  }
  if (!it.tbm && !it.doc) A.push(btn(it.pin ? '위치 고치기' : '위치 붙이기', () => openSheet({ mode: 'edit', item: it }), it.pin ? '' : 'primary'));
  A.push(btn('메모', () => editMemo(it)));
  if (it.tbm) {
    A.push(el('div', { class: 'pair tbm-pick' }, ...tbmLabels().map((l) => el('button', {
      class: 'btn small', 'aria-pressed': String(tbmOf(it) === l),
      onclick: async () => { if (tbmOf(it) === l) return; await putItem({ ...S.byId.get(it.id), tbmLabel: l }); S.names = null; renderViewer(); renderCurrent(); },
    }, 'TBM ' + l))));
  }
  if (it.kind === 'photo' && photoText(it)) A.push(btn(it.memoOff ? '사진에 글 보이기' : '사진에서 글 숨기기', () => toggleMemoOn(it)));
  if (it.kind === 'photo') A.push(btn('돌리기 ↻', () => rotateItem(it)));
  A.push(btn('공유', () => shareOne(it)));
  $('#vActions').replaceChildren(...A);
}
function viewerCtx(it) {
  return {
    name: 'viewer', save: false, host: $('#vPlan'), floor: it.floor, focus: it.pin, focusBox: it.pin && aimOf(it) ? reachOf(it) : null, onTap: null,
    drawStatic: (g) => {
      const fl = PV.floor;
      if (!fl || fl.key !== it.floor) return;
      const fan = fanOf(it);
      if (fan) svg('path', { d: fanD(fl, it.pin, fan), class: 'fan' }, g);
      for (const r of it.members || []) { const m = memberOf(fl, r); if (m) svg('polygon', { points: ptsAttr(m.pts), class: 'm-sel' }, g); }
    },
    drawDynamic: (g, px) => {
      const fl = PV.floor;
      if (!fl || fl.key !== it.floor) return;
      drawTarget(g, it, false, px);
      for (const r of it.members || []) if (r.id === 'slab') slabMark(g, r.at, px);
      pinMark(g, it.pin, px, 'pin');
    },
  };
}
// ---------------------------------------------------------------- viewer: slide to the next photo of the day, pinch or double-tap to zoom
const VZ = { s: 1, x: 0, y: 0, pts: new Map(), one: null, two: null, lastTap: 0 };
// the photos the viewer steps through: that day's, or all of them when opened from the camera's last photo
const dayList = (it) => vis().filter((i) => (V.all || i.day === it.day) && !i.draft).sort((a, b) => a.ts - b.ts);
function viewerStep(dir) {
  if (!V.item) return false;
  const list = dayList(V.item), k = list.findIndex((i) => i.id === V.item.id), t = list[k + dir];
  if (!t) return false;
  openViewer(t.id);
  return true;
}
const zoomImg = () => $('#vMedia .v-photo img');
function applyZoom() {
  const img = zoomImg();
  if (!img) return;
  const wrap = img.parentNode, W = wrap.clientWidth, H = wrap.clientHeight;
  VZ.s = Math.max(1, Math.min(5, VZ.s));
  VZ.x = Math.min(0, Math.max(W - W * VZ.s, VZ.x)); // the picture keeps covering its box
  VZ.y = Math.min(0, Math.max(H - H * VZ.s, VZ.y));
  if (VZ.s === 1) VZ.x = VZ.y = 0;
  // zoom by making the picture bigger, not by scaling a layer: Safari then draws it from the full-size photo
  img.style.transformOrigin = '0 0';
  img.style.width = VZ.s === 1 ? '' : `${W * VZ.s}px`;
  img.style.height = VZ.s === 1 ? '' : `${H * VZ.s}px`;
  img.style.transform = VZ.s === 1 ? '' : `translate(${VZ.x}px, ${VZ.y}px)`;
  wrap.classList.toggle('zoomed', VZ.s > 1);
}
function bindViewerGestures() {
  const host = $('#vMedia');
  const box = () => (zoomImg() ? zoomImg().parentNode : host).getBoundingClientRect();
  host.addEventListener('pointerdown', (e) => {
    if (e.target.closest('.memo-on, video') || !zoomImg()) return;
    VZ.pts.set(e.pointerId, [e.clientX, e.clientY]);
    try { host.setPointerCapture(e.pointerId); } catch (err) { /* fine without */ }
    if (VZ.pts.size === 1) VZ.one = { x0: e.clientX, y0: e.clientY, tx: VZ.x, ty: VZ.y, t: e.timeStamp, moved: false };
    else if (VZ.pts.size === 2) {
      const [a, b] = [...VZ.pts.values()], r = box();
      VZ.two = { d: Math.hypot(a[0] - b[0], a[1] - b[1]) || 1, s: VZ.s, cx: (a[0] + b[0]) / 2 - r.left, cy: (a[1] + b[1]) / 2 - r.top, tx: VZ.x, ty: VZ.y };
      VZ.one = null;
    }
  });
  host.addEventListener('pointermove', (e) => {
    if (!VZ.pts.has(e.pointerId)) return;
    VZ.pts.set(e.pointerId, [e.clientX, e.clientY]);
    const img = zoomImg();
    if (!img) return;
    if (VZ.two && VZ.pts.size >= 2) {
      const [a, b] = [...VZ.pts.values()], T = VZ.two;
      const s = Math.max(1, Math.min(5, (T.s * Math.hypot(a[0] - b[0], a[1] - b[1])) / T.d)), k = s / T.s;
      VZ.s = s; VZ.x = T.cx - (T.cx - T.tx) * k; VZ.y = T.cy - (T.cy - T.ty) * k;
      applyZoom();
      return;
    }
    const o = VZ.one;
    if (!o) return;
    const dx = e.clientX - o.x0, dy = e.clientY - o.y0;
    if (Math.hypot(dx, dy) > 8) o.moved = true;
    if (VZ.s > 1) { VZ.x = o.tx + dx; VZ.y = o.ty + dy; applyZoom(); return; }
    if (Math.abs(dx) > Math.abs(dy)) img.style.transform = `translateX(${dx}px)`; // the picture follows the finger
  });
  // iPhone hands a touch to scrolling with pointercancel: forget it, or the next swipe counts as a two-finger pinch
  host.addEventListener('pointercancel', (e) => {
    VZ.pts.delete(e.pointerId);
    if (VZ.pts.size < 2) VZ.two = null;
    VZ.one = null;
    const img = zoomImg();
    if (img && VZ.s === 1) img.style.transform = '';
  });
  host.addEventListener('pointerup', (e) => {
    if (!VZ.pts.has(e.pointerId)) return;
    VZ.pts.delete(e.pointerId);
    if (VZ.two) { if (VZ.pts.size < 2) VZ.two = null; return; }
    const o = VZ.one, img = zoomImg();
    VZ.one = null;
    if (!o || !img) return;
    const dx = e.clientX - o.x0, dy = e.clientY - o.y0;
    if (VZ.s === 1) {
      img.style.transform = '';
      if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.3) {
        if (!viewerStep(dx < 0 ? 1 : -1)) toast(V.all ? (dx < 0 ? '마지막 사진이에요' : '첫 사진이에요') : dx < 0 ? '이날 마지막 사진이에요' : '이날 첫 사진이에요');
        return;
      }
    }
    if (!o.moved && e.timeStamp - o.t < 300) {
      if (e.timeStamp - VZ.lastTap < 320) { // double tap: zoom in where tapped, or back out
        VZ.lastTap = 0;
        const r = box(), px = e.clientX - r.left, py = e.clientY - r.top;
        if (VZ.s > 1) VZ.s = 1;
        else { const k = 2.5; VZ.x = px - px * k; VZ.y = py - py * k; VZ.s = k; }
        applyZoom();
      } else VZ.lastTap = e.timeStamp;
    }
  });
  host.addEventListener('pointercancel', (e) => {
    VZ.pts.delete(e.pointerId);
    VZ.one = VZ.two = null;
    const img = zoomImg();
    if (img && VZ.s === 1) img.style.transform = '';
  });
}
function closeViewer() {
  $('#viewer').hidden = true;
  const v = $('#vMedia video');
  if (v) v.pause();
  $('#vMedia').replaceChildren();
  if (V.url) URL.revokeObjectURL(V.url);
  V.url = '';
  V.blob = null;
  V.out = null;
  V.item = null;
  restorePlan();
}
async function setIssue(it, v) {
  const rec = { ...it };
  if (v === 'open') rec.issue = { status: 'open' };
  else if (v === null) {
    if (!(await confirmBox('이슈를 해제할까요?', '이슈 목록에서 빠져요.', '해제'))) return;
    rec.issue = null;
  } else if (v === 'reopen') {
    if (!(await confirmBox('다시 미조치로 바꿀까요?', '조치 사진은 일반 사진으로 남아요.', '바꾸기'))) return;
    const f = rec.issue && rec.issue.fixId ? S.byId.get(rec.issue.fixId) : null;
    if (f) await putItem({ ...f, fixOf: null });
    rec.issue = { status: 'open' };
  }
  await putItem(rec);
  renderCurrent();
}
async function editMemo(it) {
  const t = await memoBox(it.memo || '');
  if (t === null) return;
  const cur = S.byId.get(it.id);
  await putItem({ ...cur, ...memoPatch(cur, t) });
  renderCurrent();
  if (V.item && V.item.id === it.id) { renderMemoOn(); prepOut(S.byId.get(it.id)); }
}
// a changed memo finds its corner again, unless it was moved by hand
function memoPatch(it, memo) {
  memo = memo || '';
  if (memo === (it.memo || '')) return {};
  return it.memoMoved ? { memo } : { memo, memoPos: null };
}
// where the memo goes is worked out once: the memo's place words and the calm corners of the picture, on the phone
async function ensureMemoPos(it) {
  const cur = S.byId.get(it.id) || it;
  if (cur.memoPos) return cur.memoPos;
  let img = null;
  try { const t = await db.get('thumbs', it.id); if (t && t.blob) img = await grayOf(t.blob); } catch (e) { img = null; }
  const pos = memoCorner(img, cur.memo);
  const now = S.byId.get(it.id);
  if (now && now.memo === cur.memo && !now.memoPos) await putItem({ ...now, memoPos: pos }).catch(() => {});
  return pos;
}
// the viewer's photo box takes the picture's own shape, so the memo sits where it will sit in the shared file
function fitPhoto(img) {
  const wrap = img.parentNode;
  if (!wrap || !img.naturalWidth) return;
  const k = Math.min($('#vMedia').clientWidth / img.naturalWidth, (window.innerHeight * 0.58) / img.naturalHeight, 1);
  wrap.style.width = Math.round(img.naturalWidth * k) + 'px';
  wrap.style.height = Math.round(img.naturalHeight * k) + 'px';
  renderMemoOn();
}
async function renderMemoOn() {
  const it = V.item && S.byId.get(V.item.id);
  const wrap = $('#vMedia .v-photo');
  if (!it || !wrap) return;
  for (const o of wrap.querySelectorAll('.memo-on')) o.remove();
  if (it.kind !== 'photo' || !photoText(it) || it.memoOff) return;
  const pos = await ensureMemoPos(it);
  if (!V.item || V.item.id !== it.id || wrap.querySelector('.memo-on')) return;
  const s = Math.min(wrap.clientWidth, wrap.clientHeight), fs = MEMO.fs * s, m = MEMO.edge * s + 'px';
  const box = el('div', { class: 'memo-on', title: '끌어서 옮기기' }, photoText(it));
  Object.assign(box.style, { fontSize: fs + 'px', padding: `${MEMO.padY * fs}px ${MEMO.padX * fs}px`, borderRadius: MEMO.r * fs + 'px' });
  box.style[pos[0] === 't' ? 'top' : 'bottom'] = m;
  box.style[pos[1] === 'l' ? 'left' : 'right'] = m;
  box.addEventListener('pointerdown', (e) => dragMemo(e, box, wrap, it.id));
  wrap.append(box);
}
// drag the memo to another corner; it stays where you put it
function dragMemo(e, box, wrap, id) {
  e.preventDefault();
  const r = wrap.getBoundingClientRect(), b = box.getBoundingClientRect();
  const dx = e.clientX - b.left, dy = e.clientY - b.top;
  let moved = false;
  try { box.setPointerCapture(e.pointerId); } catch (err) { /* fine without */ }
  const move = (ev) => {
    moved = true;
    Object.assign(box.style, { left: ev.clientX - r.left - dx + 'px', top: ev.clientY - r.top - dy + 'px', right: 'auto', bottom: 'auto' });
  };
  const up = async () => {
    box.removeEventListener('pointermove', move);
    box.removeEventListener('pointerup', up);
    box.removeEventListener('pointercancel', up);
    if (!moved) return;
    const bb = box.getBoundingClientRect();
    const pos = (bb.top + bb.height / 2 - r.top < r.height / 2 ? 't' : 'b') + (bb.left + bb.width / 2 - r.left < r.width / 2 ? 'l' : 'r');
    const cur = S.byId.get(id);
    if (cur) await putItem({ ...cur, memoPos: pos, memoMoved: true });
    renderMemoOn();
    if (V.item && V.item.id === id) prepOut(S.byId.get(id));
  };
  box.addEventListener('pointermove', move);
  box.addEventListener('pointerup', up);
  box.addEventListener('pointercancel', up);
}
// a quarter turn clockwise: only the Exif orientation changes, so the picture itself is not re-saved
let rotating = false;
async function rotateItem(it) {
  if (rotating) return;
  rotating = true;
  try {
    const cur = S.byId.get(it.id), f = await db.get('files', it.id);
    if (!cur || !f || !f.blob) return;
    const blob = await turnJpeg(f.blob, 90, cur.ts);
    if (blob === f.blob) { toast('이 사진은 돌릴 수 없어요'); return; }
    const t = await imageThumb(blob);
    await putItem({ ...cur, w: t.w, h: t.h, memoPos: null, memoMoved: false }, blob, t.thumb);
    dropThumb(it.id);
    if (V.item && V.item.id === it.id) await renderViewer(true);
    renderCurrent();
  } catch (e) {
    toast('돌리지 못했어요');
  } finally { rotating = false; }
}
async function toggleMemoOn(it) {
  const cur = S.byId.get(it.id);
  await putItem({ ...cur, memoOff: !cur.memoOff });
  renderViewerActions(S.byId.get(it.id));
  renderMemoOn();
  prepOut(S.byId.get(it.id));
}
// the file the share button hands over is made when the viewer opens (iOS opens the share sheet only right after a tap)
function prepOut(it) {
  V.out = null;
  const id = it.id, blob = V.blob;
  if (!blob) return;
  shareBlob(it, blob).then((o) => { if (V.item && V.item.id === id && V.blob === blob) V.out = o; },
    () => { if (V.item && V.item.id === id && V.blob === blob) V.out = blob; });
}
// "AI로 다듬기" under a text box: the box's text goes to the AI (the user's own key, 더보기 → AI 연결) and the answer
// takes its place; 되돌리기 puts the text from before back. head(): a line to send above it (the place), if any.
function aiRow(inp, kind, after = () => {}) {
  let before = null, busyNow = false;
  const undo = el('button', { class: 'btn small', hidden: '', onclick: () => { if (before === null) return; inp.value = before; before = null; undo.hidden = true; after(); } }, '되돌리기');
  const go = el('button', {
    class: 'btn small ai-go',
    onclick: async () => {
      const text = inp.value.trim();
      if (busyNow) return;
      if (!text) { toast('먼저 글을 적어 주세요'); return; }
      if (!S.settings.aiKey) { toast(aiErrorText({ code: 'nokey' }), 3200); return; }
      busyNow = true;
      go.disabled = true;
      go.textContent = 'AI가 쓰는 중…';
      try {
        const out = await askAI(S.settings.aiKey, kind, text, S.settings.aiStyle || '');
        if (!inp.isConnected) return;
        before = inp.value;
        inp.value = out;
        undo.hidden = false;
        after();
      } catch (e) {
        toast(aiErrorText(e), 3200);
      } finally {
        busyNow = false;
        go.disabled = false;
        go.textContent = 'AI로 다듬기';
      }
    },
  }, 'AI로 다듬기');
  return el('div', { class: 'ai-row' }, go, undo);
}
const memoBox = (value) => promptText('메모', value, { placeholder: '예: 균열 0.3mm, 다음 주 재확인', extra: (inp) => aiRow(inp, 'memo') });

// ---------------------------------------------------------------- one photo to a messenger, with where it was taken
// what the message says: where (층 · 실 · 그리드 · 부재) and the memo. Written from the record; the app has no AI.
function sendText(it) {
  if (it.tbm) return [`TBM ${tbmOf(it)}`, it.memo || ''].filter(Boolean).join('\n');
  const where = it.doc || !it.pin || seriesOf(it) ? ''
    : [floorLabel(it.floor), it.room ? it.room.name : '', it.grid || '', it.noMember ? '' : memberText(it)].filter(Boolean).join(' · ');
  return [where, it.memo || ''].filter(Boolean).join('\n');
}
// a picture of where a photo was taken: the drawing around the pin with the fan, the members or box it shows,
// a small whole-floor key with the spot marked, and a line of text under it
// the whole floor at w x h: the vector drawing rendered at that size, darkened a little so thin lines still read
const keyMaps = new Map();
async function keyMap(fl, w, h) {
  const k = `${fl.key}|${w}x${h}`;
  if (keyMaps.has(k)) return keyMaps.get(k);
  let c = null;
  if (fl.pdfPage) {
    try {
      c = await PV.snapshot(fl, [fl.plan[0], fl.plan[1], fl.plan[0] + fl.imgW / fl.k, fl.plan[1] + fl.imgH / fl.k], w * 2, h * 2);
      c = halve(c, w, h);
    } catch (e) { c = null; }
  }
  if (!c) {
    const im = await PV.floorImage(fl);
    if (im) c = halve(im, w, h);
  }
  if (c) {
    const g = c.getContext('2d');
    g.globalCompositeOperation = 'multiply';
    g.drawImage(c, 0, 0);
    g.globalCompositeOperation = 'source-over';
  }
  keyMaps.set(k, c);
  return c;
}
// a picture made smaller by halves (each step averages 2x2), so lines thin out instead of breaking
function halve(src, w, h) {
  let cur = src, cw = src.naturalWidth || src.width, ch = src.naturalHeight || src.height;
  while (cw / 2 >= w && ch / 2 >= h) {
    const c = document.createElement('canvas');
    c.width = Math.round(cw / 2); c.height = Math.round(ch / 2);
    const g = c.getContext('2d', { alpha: false });
    g.imageSmoothingQuality = 'high';
    g.drawImage(cur, 0, 0, c.width, c.height);
    cur = c; cw = c.width; ch = c.height;
  }
  const out = document.createElement('canvas');
  out.width = w; out.height = h;
  const g = out.getContext('2d', { alpha: false });
  g.fillStyle = '#fff'; g.fillRect(0, 0, w, h);
  g.imageSmoothingQuality = 'high';
  g.drawImage(cur, 0, 0, w, h);
  return out;
}
// the drawing around a photo's spot as a W x H canvas (spot, fan, members or box; the whole-floor key when asked),
// with CAP px left white under it. minW: the least width of drawing shown, in plan points (280 ≈ 80 m).
async function placeCanvas(it, W, H, { CAP = 0, key = true, minW = 280, mark = 0 } = {}) {
  const fl = it.pin ? await getFloor(it.floor) : null;
  if (!fl) return null;
  const r = reachOf(it), cx = (r[0] + r[2]) / 2, cy = (r[1] + r[3]) / 2;
  const bw = Math.max((r[2] - r[0]) * 1.8, ((r[3] - r[1]) * 1.8 * W) / H, minW, (minW * 0.75 * W) / H), bh = (bw * H) / W;
  const box = [cx - bw / 2, cy - bh / 2, cx + bw / 2, cy + bh / 2];
  const base = await PV.snapshot(fl, box, W, H);
  const c = document.createElement('canvas');
  c.width = W; c.height = H + CAP;
  const g = c.getContext('2d', { alpha: false });
  g.fillStyle = '#fff';
  g.fillRect(0, 0, W, H + CAP);
  g.drawImage(base, 0, 0);
  const k = W / bw, X = (q) => (q[0] - box[0]) * k, Y = (q) => (q[1] - box[1]) * k, u = mark || Math.max(0.6, Math.min(W, H) / 900);
  g.save();
  g.beginPath(); g.rect(0, 0, W, H); g.clip();
  g.lineJoin = 'round';
  if (!it.noMember) {
    for (const ref of it.members || []) {
      const m = memberOf(fl, ref);
      g.fillStyle = 'rgba(245,196,0,.8)'; g.strokeStyle = '#111'; g.lineWidth = 3 * u;
      if (m) {
        g.beginPath();
        m.pts.forEach((q, i) => (i ? g.lineTo(X(q), Y(q)) : g.moveTo(X(q), Y(q))));
        g.closePath(); g.fill(); g.stroke();
      } else if (ref.at) { g.fillRect(X(ref.at) - 10, Y(ref.at) - 10, 20, 20); g.strokeRect(X(ref.at) - 10, Y(ref.at) - 10, 20, 20); }
    }
  }
  if (it.area) {
    const a = it.area;
    g.fillStyle = 'rgba(255,90,31,.2)'; g.strokeStyle = '#ff5a1f'; g.lineWidth = 5 * u;
    g.fillRect(X(a), Y(a), (a[2] - a[0]) * k, (a[3] - a[1]) * k);
    g.strokeRect(X(a), Y(a), (a[2] - a[0]) * k, (a[3] - a[1]) * k);
  }
  const px = X(it.pin), py = Y(it.pin), fan = fanOf(it), t = aimOf(it);
  if (fan) {
    g.beginPath(); g.moveTo(px, py);
    for (const q of fanPoints(fl, it.pin, fan)) g.lineTo(X(q), Y(q));
    g.closePath();
    g.fillStyle = 'rgba(46,107,230,.22)'; g.fill();
    g.strokeStyle = '#2e6be6'; g.lineWidth = 3 * u; g.stroke();
  }
  if (t && Math.hypot(t[0] - it.pin[0], t[1] - it.pin[1]) > FAN_R) {
    g.setLineDash([14 * u, 10 * u]); g.strokeStyle = '#2e6be6'; g.lineWidth = 4 * u;
    g.beginPath(); g.moveTo(px, py); g.lineTo(X(t), Y(t)); g.stroke();
    g.setLineDash([]);
  }
  // the spot: orange with a halo, so it is found at a glance on a black-and-white drawing
  g.beginPath(); g.arc(px, py, 46 * u, 0, Math.PI * 2);
  g.fillStyle = 'rgba(255,90,31,.16)'; g.fill(); g.strokeStyle = '#ff5a1f'; g.lineWidth = 3 * u; g.stroke();
  g.beginPath(); g.arc(px, py, 16 * u, 0, Math.PI * 2);
  g.fillStyle = '#ff5a1f'; g.fill(); g.strokeStyle = '#fff'; g.lineWidth = 5 * u; g.stroke();
  g.beginPath(); g.arc(px, py, 19 * u, 0, Math.PI * 2);
  g.strokeStyle = '#111'; g.lineWidth = 2 * u; g.stroke();
  // the whole floor, small, with this part marked: drawn from the vector drawing at its own size (a scaled-down
  // picture of thin lines breaks up), the base picture stepped down by halves when there is no PDF
  const fw = fl.imgW / fl.k, fh = fl.imgH / fl.k;
  if (key && bw < fw * 0.6) {
    const s = Math.min(340 / fw, 340 / fh), iw = Math.round(fw * s), ih = Math.round(fh * s), ix = 18, iy = 18;
    const key = await keyMap(fl, iw, ih);
    if (key) {
      g.fillStyle = '#fff'; g.fillRect(ix - 5, iy - 5, iw + 10, ih + 10);
      g.drawImage(key, ix, iy, iw, ih);
      g.strokeStyle = '#111'; g.lineWidth = 3; g.strokeRect(ix - 5, iy - 5, iw + 10, ih + 10);
      const x0 = Math.max(0, (box[0] - fl.plan[0]) * s), y0 = Math.max(0, (box[1] - fl.plan[1]) * s);
      const x1 = Math.min(iw, (box[2] - fl.plan[0]) * s), y1 = Math.min(ih, (box[3] - fl.plan[1]) * s);
      g.fillStyle = 'rgba(227,0,15,.22)'; g.strokeStyle = '#e3000f'; g.lineWidth = 4;
      g.fillRect(ix + x0, iy + y0, Math.max(x1 - x0, 10), Math.max(y1 - y0, 10));
      g.strokeRect(ix + x0, iy + y0, Math.max(x1 - x0, 10), Math.max(y1 - y0, 10));
    }
  }
  g.restore();
  return c;
}
async function locationPicture(it) {
  const W = 1200, H = 900, CAP = 132;
  const c = await placeCanvas(it, W, H, { CAP });
  if (!c) return null;
  const g = c.getContext('2d');
  g.fillStyle = '#111';
  g.fillRect(0, H, W, 4);
  const fam = 'Pretendard, -apple-system, "Apple SD Gothic Neo", "Malgun Gothic", "Noto Sans KR", sans-serif';
  try { await document.fonts.load(`800 42px Pretendard`); await document.fonts.load(`700 32px Pretendard`); } catch (e) { /* the phone's own font */ }
  const line = (text, y, size, weight, color) => {
    let sz = size;
    g.font = `${weight} ${sz}px ${fam}`;
    while (g.measureText(text).width > W - 56 && sz > 20) { sz -= 2; g.font = `${weight} ${sz}px ${fam}`; }
    g.fillStyle = color;
    g.fillText(text, 28, y);
  };
  line([floorLabel(it.floor), it.room ? it.room.name : '', it.grid || ''].filter(Boolean).join(' · '), H + 60, 42, 800, '#111');
  line([it.noMember ? (it.area ? '범위 표시' : '') : memberText(it), `${md(it.day)} ${timeOf(it.ts)}`].filter(Boolean).join(' · '), H + 108, 32, 700, '#5a5a57');
  let blob = await new Promise((res) => c.toBlob(res, 'image/jpeg', 0.9));
  if (!blob) return null;
  try { blob = await withExif(blob, it.ts + 1000, W, H + CAP); } catch (e) { /* as it is */ }
  return blob;
}
// 공유 — one photo from the viewer or several picked on the day page, the same dialog: choose what goes
// (사진 · 도면 위치 · 글), then the share sheet. Files go in order, each photo followed by its 도면 위치.
// The choice is remembered. With several, the message has one numbered block per photo, and 메일용 25MB씩 can split.
const shareOne = (it) => shareSet([it]);
function sendTextOf(list) {
  if (list.length === 1) return sendText(list[0]);
  const blocks = list.map((it, i) => [i + 1, sendText(it)]).filter(([, t]) => t);
  return blocks.map(([n, t]) => (blocks.length > 1 ? `${n}. ${t}` : t)).join('\n\n');
}
function shareSet(list) {
  list = list.filter((i) => i && !i.draft).sort((a, b) => a.ts - b.ts);
  if (!list.length) return Promise.resolve();
  const one = list.length === 1, nm = uniqueNames(list);
  const parts = { photo: true, plan: true, text: true, ...(S.settings.shareParts || {}) };
  const located = list.filter((it) => it.pin && S.floors.some((f) => f.key === it.floor));
  const canPlan = located.length > 0;
  const photos = new Map(), plans = new Map(), failed = new Set();
  if (one && V.item && V.item.id === list[0].id && V.out) photos.set(list[0].id, V.out);
  let open = true, sentIds = new Set(), sentN = 0;
  const urls = [];
  return openDialog((box, close) => {
    const info = el('p', { class: 'muted' }, ''), note = el('p', { class: 'pre send-note' }, '');
    const txt = el('textarea', { class: 'send-text', rows: one ? 3 : 4, placeholder: '같이 보낼 글' });
    txt.value = sendTextOf(list);
    const go = el('button', { class: 'btn primary', disabled: true }, '보내기');
    const prev = el('div', { class: 'send-prev' + (one ? '' : ' strip') });
    const on = (k) => !!parts[k] && (k !== 'plan' || (canPlan && located.some((it) => !failed.has(it.id)))) && (k !== 'text' || !!txt.value.trim());
    const keys = [['photo', one && list[0].kind === 'video' ? '영상' : '사진'], ['plan', '도면 위치'], ['text', '글']].map(([k, l]) => el('button', {
      'data-k': k, disabled: k === 'plan' && !canPlan ? '' : null,
      onclick: () => { parts[k] = !parts[k]; S.settings.shareParts = { ...parts }; saveSettings(); paint(); },
    }, l));
    // what goes, in order, still to send
    const filesNow = () => {
      const out = [];
      for (const it of list) {
        if (sentIds.has(it.id)) continue;
        const ph = photos.get(it.id), pl = plans.get(it.id), base = nm.get(it.id) || nameOf(it);
        if (on('photo') && ph) out.push({ id: it.id, blob: ph, name: base, mime: it.mime, ts: it.ts, photo: true, kind: it.kind });
        if (on('plan') && pl) out.push({ id: it.id, blob: pl, name: base.replace(/\.[^.]+$/, '') + '_위치.jpg', mime: 'image/jpeg', ts: it.ts + 1000 });
      }
      return out;
    };
    let shown = '';
    const paintPrev = (files) => {
      const key = files.map((f) => f.name).join('|');
      if (key === shown) return;
      shown = key;
      urls.splice(0).forEach((u) => URL.revokeObjectURL(u));
      const max = one ? 2 : 12, kids = [];
      for (const f of files.slice(0, max)) {
        if (f.kind === 'video') { kids.push(el('div', { class: 'send-vid' }, '영상')); continue; }
        const u = URL.createObjectURL(f.blob);
        urls.push(u);
        kids.push(el('img', { src: u, alt: f.name }));
      }
      if (files.length > max) kids.push(el('div', { class: 'send-more' }, `+${files.length - max}`));
      prev.replaceChildren(...kids);
    };
    const paint = () => {
      keys.forEach((b) => b.setAttribute('aria-pressed', String(!!parts[b.dataset.k] && !(b.dataset.k === 'plan' && !canPlan))));
      txt.hidden = !parts.text;
      ai.hidden = !parts.text;
      const left = list.filter((it) => !sentIds.has(it.id));
      const waitPh = on('photo') && left.some((it) => !photos.has(it.id) && !failed.has('f' + it.id));
      const waitPl = on('plan') && left.some((it) => located.includes(it) && !plans.has(it.id) && !failed.has(it.id));
      const files = waitPh || waitPl ? [] : filesNow();
      paintPrev(files);
      prev.hidden = !files.length;
      const sets = S.settings.mailFit && !one ? splitBySize(files) : [files];
      go.textContent = sets.length > 1 || sentN ? `보내기 ${sentN + 1}/${sentN + sets.length}` : '보내기';
      go.disabled = waitPh || waitPl || !(files.length || on('text'));
      const done = list.filter((it) => photos.has(it.id) || failed.has('f' + it.id)).length + located.filter((it) => plans.has(it.id) || failed.has(it.id)).length;
      const lost = located.filter((it) => failed.has(it.id)).length;
      info.textContent = waitPh || waitPl ? `준비하는 중… ${done}/${list.length + (parts.plan ? located.length : 0)}`
        : parts.plan && canPlan && lost ? `도면 그림 ${lost}장을 만들지 못했어요.`
        : parts.plan && !canPlan ? '위치를 붙인 사진만 도면 위치를 보낼 수 있어요.'
        : parts.plan && located.length < left.length && !one ? `위치 없는 사진 ${left.length - located.length}장은 도면 위치 없이 가요.` : '';
      info.hidden = !info.textContent;
      if (!one) {
        const size = files.reduce((t, x) => t + x.blob.size, 0);
        note.textContent = files.length ? `${files.length}개 · ${fmtBytes(size)}` + (sets.length > 1 ? ` · 메일 한 통에 25MB까지라 ${sets.length}번으로 나눠요.` : '') : '';
        note.hidden = !note.textContent;
      } else note.hidden = true;
    };
    const ai = aiRow(txt, 'message', () => paint());
    txt.oninput = paint;
    (async () => {
      for (const it of list) {
        if (!open) return;
        if (!photos.has(it.id)) {
          const f = await db.get('files', it.id).catch(() => null);
          if (f && f.blob) photos.set(it.id, await shareBlob(it, f.blob).catch(() => f.blob)); else failed.add('f' + it.id);
        }
        if (open) paint();
      }
    })();
    (async () => {
      for (const it of located) {
        if (!open) return;
        try { const b = await locationPicture(it); if (b) plans.set(it.id, b); else failed.add(it.id); } catch (e) { failed.add(it.id); console.warn('도면 위치 그림', e && e.stack || e); }
        if (open) paint();
      }
    })();
    go.onclick = () => {
      const files = filesNow(), sets = S.settings.mailFit && !one ? splitBySize(files) : [files], part = sets[0] || [];
      const text = on('text') && !sentN ? txt.value.trim() : '';
      shareFiles(part, text).then(async (r) => {
        if (r === 'unsupported') { // a computer: the files are downloaded, the text is copied
          for (const f of part) await shareOrDownload(f.blob, f.name, f.ts);
          if (text && navigator.clipboard) navigator.clipboard.writeText(text).catch(() => {});
          r = part.length || text ? 'shared' : r;
        }
        if (r !== 'shared') return;
        const ids = [...new Set(part.filter((f) => f.photo).map((f) => f.id))];
        if (ids.length) markShared(ids);
        if (sets.length > 1) { part.forEach((f) => sentIds.add(f.id)); sentN++; shown = ''; paint(); return; }
        if (!one) toast(`${list.length}장을 보냈어요`);
        close();
      });
    };
    box.append(el('h3', {}, one ? '보내기' : `보내기 · ${list.length}장`), el('div', { class: 'seg send-parts' }, ...keys), prev, txt, ai,
      one ? null : mailSeg(() => { shown = ''; paint(); }), note, info,
      el('div', { class: 'd-actions' }, el('button', { class: 'btn', onclick: () => close() }, '닫기'), go));
    paint();
  }, { dismiss: one }).then(() => { open = false; urls.forEach((u) => URL.revokeObjectURL(u)); });
}

// ================================================================ days tab
const D = { selecting: false, sel: new Set(), suppressClick: false };

function cellFor(it, { tag = 'button', onClick = null, label = null, selectable = false } = {}) {
  const c = el(tag, { class: 'cell' + (selectable && D.selecting && D.sel.has(it.id) ? ' sel' : ''), 'data-id': selectable ? it.id : null });
  thumbUrl(it.id).then((u) => { if (u) c.style.backgroundImage = `url("${u}")`; });
  const t = label === null ? timeOf(it.ts) : label;
  if (t) c.append(el('span', { class: 't' }, t));
  const b = el('span', { class: 'b' });
  if (it.kind === 'video') b.append(el('span', { class: 'badge video' }, '영상'));
  if (it.doc) b.append(el('span', { class: 'badge doc' }, '문서'));
  if (!it.tbm && !it.doc && !it.pin && !seriesOf(it)) b.append(el('span', { class: 'badge nopin' }, '위치 없음'));
  if (it.issue) b.append(el('span', { class: 'badge ' + (it.issue.status === 'open' ? 'open' : 'done') }, it.issue.status === 'open' ? '이슈' : '조치됨'));
  if (it.fixOf) b.append(el('span', { class: 'badge done' }, '조치 후'));
  if (it.memo) b.append(el('span', { class: 'badge' }, '메모'));
  if (S.pc && S.pc.has(it.id)) b.append(el('span', { class: 'badge sent' }, 'PC'));
  else if (S.shared.has(it.id)) b.append(el('span', { class: 'badge sent' }, '보냄'));
  c.append(b);
  if (tag === 'button') {
    c.onclick = () => {
      if (D.suppressClick) { D.suppressClick = false; return null; }
      if (onClick) return onClick(it, c);
      if (selectable && D.selecting) {
        if (D.sel.has(it.id)) D.sel.delete(it.id); else D.sel.add(it.id);
        c.classList.toggle('sel', D.sel.has(it.id));
        renderSelBar();
        return null;
      }
      return openViewer(it.id);
    };
  }
  return c;
}

function backupDue() {
  const items = vis();
  if (!items.length) return null;
  const last = S.settings.lastBackup || 0;
  const newer = items.filter((i) => i.ts > last).length;
  if (!newer) return null;
  const since = last || items[0].ts;
  const days = Math.floor((Date.now() - since) / 864e5);
  return days >= 7 ? { days, newer, never: !last } : null;
}

function renderDays() {
  const day = S.day;
  const its = vis().filter((i) => i.day === day);
  $('#dTitle').textContent = dayLabel(day) + (day === today() ? ' · 오늘' : '');
  $('#dNext').disabled = day >= today();
  const tbm = its.filter((i) => i.tbm), rest = its.filter((i) => !i.tbm);

  const due = backupDue(), bb = $('#backupBanner');
  if (due) {
    bb.replaceChildren(el('span', {}, due.never ? `아직 백업한 적이 없어요 (사진 ${due.newer}개).` : `마지막 백업이 ${due.days}일 전이에요 (새 사진 ${due.newer}개).`),
      el('button', { class: 'btn small', onclick: () => makeBackup() }, '백업'));
    bb.hidden = false;
  } else bb.hidden = true;

  const card = $('#tbmCard');
  const missing = !tbm.length && (rest.length > 0 || day === today());
  card.classList.toggle('missing', missing);
  const row = el('div', { class: 'row' },
    day === today() ? el('button', { class: 'add', onclick: startTbm }, '+ 찍기') : null,
    el('button', { class: 'add', onclick: () => importMedia(day, true) }, '+ 앨범'),
    ...tbm.map((it) => cellFor(it, { selectable: true, label: `${tbmOf(it)} ${timeOf(it.ts)}` })));
  // the row folds away with the arrow (remembered)
  const open = !S.settings.tbmFold;
  row.hidden = !open;
  const chev = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  chev.setAttribute('width', '18'); chev.setAttribute('height', '18'); chev.setAttribute('viewBox', '0 0 24 24'); chev.setAttribute('aria-hidden', 'true');
  chev.innerHTML = '<path d="M6 9l6 6 6-6" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>';
  card.replaceChildren(el('h3', {}, el('button', {
    class: 'fold', 'aria-expanded': String(open), 'aria-label': open ? 'TBM 접기' : 'TBM 펼치기',
    onclick: () => { S.settings.tbmFold = open; saveSettings(); renderCurrent(); },
  }, 'TBM', el('small', { class: missing ? 'warn' : 'muted' }, tbm.length ? `${tbm.length}장` : '아직 없어요'), chev),
  tbm.length ? el('button', { class: 'btn small tbm-send', onclick: () => sendTbm(day) }, '보내기') : null), row);

  renderSeriesCard(day);
  renderPCBar(day);
  $('#dGrid').replaceChildren(...rest.map((it) => cellFor(it, { selectable: true })));
  $('#dEmpty').hidden = rest.length > 0;
  $('#dCount').textContent = rest.length ? `사진 ${rest.length}장` : '사진';
  renderSelBar();
}
function renderSelBar() {
  $('#dSelect').textContent = D.selecting ? '취소' : '선택';
  $('#dSelBar').hidden = !D.selecting;
  $('#scr-days').classList.toggle('selecting', D.selecting);
  $('#dSelCount').textContent = `${D.sel.size}개`;
  for (const id of ['dSelMemo', 'dSelNum', 'dSelShare', 'dSelReport', 'dSelExport', 'dSelDelete']) $('#' + id).disabled = D.sel.size === 0;
}
// ---------------------------------------------------------------- drag to select (day page)
// In 선택 mode, slide sideways across photos to select them; moving up or down then takes whole rows, like the
// Photos app. A swipe that starts up or down scrolls instead. Pressing and holding a photo starts selecting from
// it, even outside 선택 mode. In 선택 mode the photos take the touch themselves (touch-action: none), because
// iPhone Safari otherwise starts scrolling at the first slant of the finger and drops the selection.
const DS = { active: false, pending: null, anchor: -1, target: true, base: null, x: 0, y: 0, raf: 0, hold: 0, scroll: null, glide: 0 };
const dayCells = () => [...$$('#tbmCard .cell[data-id]'), ...$$('#dGrid .cell[data-id]')];
function cellIndexAt(x, y) {
  const t = document.elementFromPoint(x, y);
  const c = t && t.closest ? t.closest('#scr-days .cell[data-id]') : null;
  return c ? dayCells().indexOf(c) : -1;
}
function dsApply(idx) {
  if (idx < 0 || DS.anchor < 0) return;
  const lo = Math.min(DS.anchor, idx), hi = Math.max(DS.anchor, idx);
  dayCells().forEach((c, i) => {
    const id = c.dataset.id;
    const on = i >= lo && i <= hi ? DS.target : DS.base.has(id);
    if (on) D.sel.add(id); else D.sel.delete(id);
    c.classList.toggle('sel', on);
  });
  renderSelBar();
}
function dsStart(id, pointerId) {
  const idx = dayCells().findIndex((c) => c.dataset.id === id);
  if (idx < 0) return;
  if (!D.selecting) { D.selecting = true; D.sel.clear(); }
  DS.active = true;
  DS.anchor = idx;
  DS.base = new Set(D.sel);
  DS.target = !D.sel.has(id);
  try { $('#scr-days').setPointerCapture(pointerId); } catch (e) { /* the finger already lifted */ }
  dsApply(idx);
  cancelAnimationFrame(DS.raf);
  DS.raf = requestAnimationFrame(dsTick);
}
// near the top or bottom edge the list scrolls under the finger and selection follows
function dsTick() {
  if (!DS.active) return;
  const sc = $('#scr-days .scroll');
  const r = sc.getBoundingClientRect();
  let v = 0;
  if (DS.y < r.top + 56) v = -Math.ceil((r.top + 56 - DS.y) / 5);
  else if (DS.y > r.bottom - 56) v = Math.ceil((DS.y - (r.bottom - 56)) / 5);
  if (v) { sc.scrollTop += v; dsApply(cellIndexAt(DS.x, DS.y)); }
  DS.raf = requestAnimationFrame(dsTick);
}
function bindDragSelect() {
  const root = $('#scr-days');
  root.addEventListener('pointerdown', (e) => {
    const c = e.target.closest ? e.target.closest('.cell[data-id]') : null;
    if (!c || c.closest('#tbmCard') || (e.pointerType === 'mouse' && e.button !== 0)) return; // the TBM row scrolls sideways; taps still select
    cancelAnimationFrame(DS.glide);
    DS.pending = { x0: e.clientX, y0: e.clientY, id: c.dataset.id, pid: e.pointerId };
    DS.x = e.clientX; DS.y = e.clientY;
    clearTimeout(DS.hold);
    DS.hold = setTimeout(() => {
      const p = DS.pending;
      if (p && !DS.active) dsStart(p.id, p.pid);
    }, 450);
  });
  root.addEventListener('pointermove', (e) => {
    DS.x = e.clientX; DS.y = e.clientY;
    if (DS.active) { dsApply(cellIndexAt(e.clientX, e.clientY)); return; }
    const s = DS.scroll;
    if (s) {
      s.el.scrollTop = s.top - (e.clientY - s.y0);
      const dt = Math.max(1, e.timeStamp - s.t);
      s.v = (s.y - e.clientY) / dt;
      s.y = e.clientY; s.t = e.timeStamp;
      return;
    }
    const p = DS.pending;
    if (!p) return;
    const dx = e.clientX - p.x0, dy = e.clientY - p.y0;
    if (Math.hypot(dx, dy) < 8) return;
    clearTimeout(DS.hold);
    DS.pending = null;
    if (!D.selecting) return; // outside 선택 mode the page scrolls by itself
    if (Math.abs(dx) >= Math.abs(dy)) { dsStart(p.id, p.pid); dsApply(cellIndexAt(e.clientX, e.clientY)); return; }
    const sc = $('#scr-days .scroll');
    DS.scroll = { el: sc, top: sc.scrollTop, y0: p.y0, y: e.clientY, t: e.timeStamp, v: 0 };
    sc.scrollTop = DS.scroll.top - dy;
    try { root.setPointerCapture(p.pid); } catch (err) { /* fine without */ }
  });
  const up = () => {
    clearTimeout(DS.hold);
    DS.pending = null;
    if (DS.scroll) { // let the list glide a little, like a normal swipe
      const s = DS.scroll;
      DS.scroll = null;
      let v = s.v;
      cancelAnimationFrame(DS.glide);
      const glide = () => { if (Math.abs(v) < 0.02) return; s.el.scrollTop += v * 16; v *= 0.94; DS.glide = requestAnimationFrame(glide); };
      DS.glide = requestAnimationFrame(glide);
      D.suppressClick = true;
      setTimeout(() => { D.suppressClick = false; }, 0);
      return;
    }
    if (!DS.active) return;
    DS.active = false;
    cancelAnimationFrame(DS.raf);
    D.suppressClick = true; // the lift that ends a drag is not a tap on a photo
    setTimeout(() => { D.suppressClick = false; }, 0);
  };
  root.addEventListener('pointerup', up);
  root.addEventListener('pointercancel', up);
  root.addEventListener('touchmove', (e) => { if ((DS.active || DS.scroll) && e.cancelable) e.preventDefault(); }, { passive: false });
}

function stepDay(dir) {
  const days = [...new Set(vis().map((i) => i.day))].sort();
  let t;
  if (dir < 0) {
    const prev = days.filter((d) => d < S.day);
    t = prev.length ? prev[prev.length - 1] : addDays(S.day, -1);
  } else {
    const next = days.filter((d) => d > S.day && d <= today());
    t = next.length ? next[0] : today();
  }
  S.day = t > today() ? today() : t;
  D.sel.clear();
  renderDays();
}
async function openCalendar() {
  let ym = S.day.slice(0, 7);
  const info = new Map();
  for (const i of vis()) { const d = info.get(i.day) || { n: 0, tbm: 0 }; d.n++; if (i.tbm) d.tbm++; info.set(i.day, d); }
  const shift = (s, k) => { const [y, m] = s.split('-').map(Number); const d = new Date(y, m - 1 + k, 1); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; };
  const pick = await openDialog((box, close) => {
    const head = el('div', { class: 'cal-head' });
    const grid = el('div', { class: 'cal' });
    const draw = () => {
      const [y, m] = ym.split('-').map(Number);
      head.replaceChildren(
        el('button', { class: 'icon-btn', 'aria-label': '이전 달', onclick: () => { ym = shift(ym, -1); draw(); } }, '‹'),
        el('b', {}, `${y}년 ${m}월`),
        el('button', { class: 'icon-btn', 'aria-label': '다음 달', onclick: () => { ym = shift(ym, 1); draw(); } }, '›'));
      grid.replaceChildren(...['일', '월', '화', '수', '목', '금', '토'].map((w) => el('div', { class: 'h' }, w)));
      const first = new Date(y, m - 1, 1).getDay(), n = new Date(y, m, 0).getDate();
      for (let i = 0; i < first; i++) grid.append(el('span'));
      for (let d = 1; d <= n; d++) {
        const day = `${ym}-${String(d).padStart(2, '0')}`;
        const x = info.get(day);
        const cls = [x ? 'has' : '', x && !x.tbm ? 'notbm' : '', day === today() ? 'today' : '', day === S.day ? 'cur' : ''].filter(Boolean).join(' ');
        grid.append(el('button', { class: cls, disabled: day > today(), onclick: () => close(day) }, d));
      }
    };
    draw();
    box.append(el('h3', {}, '날짜 고르기'), head, grid,
      el('p', { class: 'cal-note' }, '점: 사진 있는 날 · 주황 테두리: 사진은 있는데 TBM이 없는 날'),
      el('div', { class: 'd-actions' },
        el('button', { class: 'btn', onclick: () => close(today()) }, '오늘'),
        el('button', { class: 'btn', onclick: () => close(undefined) }, '닫기')));
  });
  if (pick) { S.day = pick; D.sel.clear(); renderDays(); }
}

// photos taken outside the app (or TBM shot with the phone camera) for a given day
async function importMedia(day, tbm, target = null) {
  const files = await pickFiles({ accept: tbm ? 'image/*' : 'image/*,video/*', multiple: true });
  if (!files.length) return;
  let labsOf = files.map(() => tbmLabels()[0]);
  if (tbm && tbmLabels().length > 1) {
    labsOf = await pickTbmLabels(files);
    if (!labsOf) return;
  }
  const b = busy('사진 넣는 중…');
  let k = 0;
  try {
    for (const f of files) {
      const isVideo = /^video\//.test(f.type);
      let t = { thumb: null, w: 0, h: 0 };
      try { t = isVideo ? await videoThumb(f) : await imageThumb(f); } catch (e) { /* no thumbnail */ }
      const shot = isVideo ? null : await shotTime(f);
      // onto a member: the photo keeps its own date; into a day: its own time if it was taken that day
      const ts = target ? (shot || f.lastModified || Date.now()) + k
        : shot && dayOf(shot) === day ? shot : f.lastModified && dayOf(f.lastModified) === day ? f.lastModified : dayStart(day) + 8 * 3600e3 + k * 1000;
      const blob = isVideo ? f : await outBlob({ kind: 'photo', ts, w: t.w, h: t.h }, f);
      const media = { blob, kind: isVideo ? 'video' : 'photo', mime: f.type || 'image/jpeg', lens: 'album', w: t.w, h: t.h };
      await putItem(newRecord(media, ts, target ? targetFields(target) : tbm ? { tbm: true, tbmLabel: labsOf[k], floor: null } : {}), blob, t.thumb);
      k++;
      b.set(`사진 넣는 중… ${k}/${files.length}`);
    }
  } catch (e) {
    alertBox('일부만 넣었어요', `${k}개를 넣었어요. ${(e && e.message) || ''}`);
  } finally { b.done(); }
  if (k) S.names = null;
  if (k) toast(target ? `${target.mark}에 ${k}개를 올렸어요` : tbm ? `TBM 사진 ${k}장을 넣었어요 (${tbmLabels().map((l) => `${l} ${labsOf.slice(0, k).filter((x) => x === l).length}`).join(' · ')})` : `${k}개를 넣었어요. 위치는 사진을 눌러 붙이세요.`, 2600);
  renderCurrent();
  if (target && S.tab === 'plan' && S.planTap) onPlanTap(S.planTap);
}

// TBM photos from the album: a trade for each photo. Picked in order (건축 2, 안전 2, 전기 2) they split evenly by
// default; otherwise tap the trade under each picture.
function pickTbmLabels(files) {
  const labs = tbmLabels(), urls = files.map((f) => URL.createObjectURL(f));
  const n = Math.ceil(files.length / labs.length);
  const even = (i) => labs[Math.min(labs.length - 1, Math.floor(i / n))];
  const cur = files.map((_, i) => (files.length % labs.length === 0 ? even(i) : labs[0]));
  return openDialog((box, close) => {
    const rows = files.map((f, i) => {
      const keys = labs.map((l) => el('button', { onclick: () => { cur[i] = l; paint(); } }, l));
      return { keys, row: el('div', { class: 'tbm-pick-row' }, el('img', { src: urls[i], alt: `${i + 1}번째 사진` }), el('div', { class: 'seg' }, ...keys)) };
    });
    const paint = () => rows.forEach((r, i) => r.keys.forEach((k, j) => k.setAttribute('aria-pressed', String(cur[i] === labs[j]))));
    paint();
    box.append(el('h3', {}, `TBM 사진 ${files.length}장 · 공종 고르기`),
      el('div', { class: 'btns' },
        files.length > 1 ? el('button', { class: 'btn small', onclick: () => { files.forEach((_, i) => { cur[i] = even(i); }); paint(); } }, `${n}장씩 차례로`) : null,
        ...labs.map((l) => el('button', { class: 'btn small', onclick: () => { cur.fill(l); paint(); } }, `모두 ${l}`))),
      el('div', { class: 'tbm-pick-list' }, ...rows.map((r) => r.row)),
      el('div', { class: 'd-actions' }, el('button', { class: 'btn', onclick: () => close(null) }, '취소'), el('button', { class: 'btn primary', onclick: () => close(cur.slice()) }, '넣기')));
  }, { dismiss: false }).then((r) => { urls.forEach((u) => URL.revokeObjectURL(u)); return r || null; });
}
// photos straight onto a member chosen on the drawing tab: the location is the member, no location step
function targetOf(fl, m) {
  const c = centroid(m.pts).map(r2), room = PV.roomAt(c);
  return {
    floor: fl.key, mark: m.mark || m.type || '부재', pin: c, members: [{ id: m.id, mark: m.mark || '', type: m.type, at: c, c }],
    room: room ? { code: room.code || '', name: room.name || '', type: room.type || '' } : null, grid: PV.gridOf(c),
  };
}
const targetFields = (t) => ({ floor: t.floor, pin: t.pin.slice(), members: t.members.map((m) => ({ ...m })), room: t.room, grid: t.grid, noMember: false, fan: null });
function startTarget(t) {
  S.mode = 'target';
  S.target = t;
  S.targetCount = 0;
  S.fixOf = null;
  showTab('camera');
  renderCamBanner();
}
function endTarget() { S.mode = 'normal'; S.target = null; renderCamBanner(); }

// ================================================================ plan tab
// which photos the drawing shows: a period, issues only, words found in the memo · 부재 · 실 (kept until the app closes)
const PF = { when: 'all', day: '', kind: 'all', q: '' };
const pfOn = () => PF.when !== 'all' || PF.kind !== 'all' || !!PF.q.trim();
function pfMatch(it) {
  if (PF.kind === 'issue' && !it.issue) return false;
  if (PF.kind === 'open' && !(it.issue && it.issue.status === 'open')) return false;
  if (PF.when === 'today' && it.day !== today()) return false;
  if ((PF.when === '7' || PF.when === '30') && daysBetween(it.day, today()) >= +PF.when) return false;
  if (PF.when === 'day' && PF.day && it.day !== PF.day) return false;
  const words = PF.q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length) {
    const hay = [it.memo, it.room && it.room.name, it.room && it.room.code, it.noMember ? '' : memberText(it), it.grid, names().get(it.id)]
      .filter(Boolean).join(' ').toLowerCase().replace(/\s+/g, '');
    for (const w of words) if (!hay.includes(w)) return false;
  }
  return true;
}
// the photo taken last always shows on the drawing, whatever is picked above, with its own mark
function latestLocated() {
  let best = null;
  for (const i of S.items) if (!i.draft && i.pin && i.floor && (!best || i.ts > best.ts)) best = i;
  return best;
}
const planItems = () => { const last = latestLocated(); return vis().filter((i) => i.pin && i.floor && (pfMatch(i) || i === last)); };
function renderPlanFilter() {
  $('#pfWhen').value = PF.when;
  $('#pfKind').value = PF.kind;
  $('#pfDay').hidden = PF.when !== 'day';
  if (PF.when === 'day') $('#pfDay').value = PF.day;
  if ($('#pfFind').value !== PF.q) $('#pfFind').value = PF.q;
  $('#pfWhen').classList.toggle('on', PF.when !== 'all');
  $('#pfDay').classList.toggle('on', PF.when === 'day');
  $('#pfKind').classList.toggle('on', PF.kind !== 'all');
  $('#pfFind').classList.toggle('on', !!PF.q.trim());
  $('#pfState').hidden = !pfOn();
  if (pfOn()) {
    const last = latestLocated(), extra = last && !pfMatch(last) ? last : null;
    const all = planItems().filter((i) => i !== extra), here = all.filter((i) => i.floor === S.planFloor).length;
    $('#pfCount').textContent = `골라 보는 중 · 이 층 ${here}장 · 모든 층 ${all.length}장${extra ? ' · 방금 찍은 1장은 늘 보여요' : ''}`;
  }
}
function planFilterChanged() {
  S.planSel = null;
  $('#pSheet').hidden = true;
  renderPlanFilter();
  renderPlanChips();
  if (planCtx && planCtx.name === 'tab') PV.refresh();
}
let planPins = [];
function planTabCtx() {
  return { name: 'tab', host: $('#pHost'), floor: S.planFloor, rooms: S.settings.showRooms, onTap: onPlanTap, drawStatic: drawPlanStatic, drawDynamic: drawPlanDynamic };
}
function renderPlanTab() {
  if (!S.planFloor || !S.floors.some((f) => f.key === S.planFloor)) S.planFloor = S.settings.capFloor || (S.floors[0] && S.floors[0].key);
  renderPlanChips();
  renderPlanFilter();
  $('#pRooms').checked = !!S.settings.showRooms;
  return usePlan(planTabCtx());
}
function renderPlanChips() {
  const counts = new Map();
  for (const i of planItems()) counts.set(i.floor, (counts.get(i.floor) || 0) + 1);
  $('#pFloors').replaceChildren(...S.floors.map((f) => el('button', {
    'aria-pressed': String(f.key === S.planFloor),
    onclick: () => {
      if (f.key === S.planFloor) return;
      S.planFloor = f.key;
      S.planSel = null;
      $('#pSheet').hidden = true;
      renderPlanTab();
    },
  }, floorShort(f.key), counts.get(f.key) ? el('small', {}, ' ' + counts.get(f.key)) : null)));
}
function drawPlanStatic(g) {
  const fl = PV.floor;
  planPins = [];
  if (!fl) return;
  const state = new Map(), slabs = new Map();
  for (const it of planItems()) {
    if (it.floor !== fl.key) continue;
    const open = !!(it.issue && it.issue.status === 'open');
    let any = false;
    for (const r of it.members || []) {
      if (r.id === 'slab') {
        const sp = PV.slabAt(r.at, fl);
        if (!sp) continue;
        any = true;
        if (open) slabs.set(sp, 'open'); else if (!slabs.has(sp)) slabs.set(sp, 'photo');
        continue;
      }
      if (typeof r.id !== 'number') continue;
      any = true;
      if (open) state.set(r.id, 'open'); else if (!state.has(r.id)) state.set(r.id, 'photo');
    }
    if (!any) planPins.push({ p: it.pin, open });
  }
  for (const want of ['photo', 'open']) for (const [sp, st] of slabs) if (st === want) svg('polygon', { points: ptsAttr(sp.pts), class: st === 'open' ? 'm-open' : 'm-photo' }, g);
  const byId = memMap(fl);
  for (const want of ['photo', 'open']) {
    for (const [id, st] of state) {
      if (st !== want) continue;
      const m = byId.get(id);
      if (m) svg('polygon', { points: ptsAttr(m.pts), class: st === 'open' ? 'm-open' : 'm-photo' }, g);
    }
  }
  const sel = S.planSel;
  if (sel && sel.floor === fl.key && sel.memberId != null) {
    const m = byId.get(sel.memberId);
    if (m) svg('polygon', { points: ptsAttr(m.pts), class: 'm-sel' }, g);
  }
  if (sel && sel.floor === fl.key && sel.slab) svg('polygon', { points: ptsAttr(sel.slab.pts), class: 'm-sel' }, g);
}
function drawPlanDynamic(g, px) {
  const fl = PV.floor;
  if (!fl) return;
  // a filled dot with a white ring and a dark edge: it stands out on a white drawing and on dark hatching alike
  for (const q of [...planPins].sort((a, b) => a.open - b.open)) { // open issues on top
    svg('circle', { cx: q.p[0], cy: q.p[1], r: 5 * px, class: 'pin-edge', 'stroke-width': 1 * px }, g);
    svg('circle', { cx: q.p[0], cy: q.p[1], r: 3.6 * px, class: q.open ? 'pin-open' : 'pin-dot', 'stroke-width': 1.6 * px }, g);
  }
  // 방금: a ring and a tag on the last photo, so where you just were is easy to find again
  const last = latestLocated();
  if (last && last.floor === fl.key) {
    const [x, y] = last.pin;
    svg('circle', { cx: x, cy: y, r: 11 * px, class: 'last-ring', 'stroke-width': 3 * px }, g);
    const t = svg('text', { x: x + 14 * px, y: y - 10 * px, class: 'last-tag', 'font-size': 13 * px, 'stroke-width': 3.5 * px }, g);
    t.textContent = `방금 ${timeOf(last.ts)}`;
  }
  const sel = S.planSel;
  if (sel && sel.floor === fl.key && sel.p) svg('circle', { cx: sel.p[0], cy: sel.p[1], r: 22 * px, class: 'tap-ring', 'stroke-width': 2 * px }, g);
}
function onPlanTap(p) {
  const fl = PV.floor;
  if (!fl) return;
  S.planTap = p;
  const located = planItems().filter((i) => i.floor === fl.key);
  const m = PV.hitMember(p);
  let list = [], title = '', target = null;
  if (m) {
    // a member always opens its sheet, with + 찍기 · + 앨범 to put photos straight onto it
    target = targetOf(fl, m);
    list = located.filter((i) => (i.members || []).some((r) => r.id === m.id));
    S.planSel = { floor: fl.key, memberId: m.id };
    const near = list.length ? [] : located.filter((i) => Math.hypot(i.pin[0] - p[0], i.pin[1] - p[1]) < 22 * PV.ptPerPx());
    title = `${target.mark} · ${list.length ? `${list.length}장` : near.length ? `사진 없음 · 근처 ${near.length}장` : '사진 없음'}`;
    if (near.length) list = near;
    const spec = memberSpec(fl.key, m);
    if (spec) title += `\n${spec}`;
  }
  const sp = !target ? PV.slabAt(p) : null;
  if (!list.length && !target && !sp) {
    const tol = 22 * PV.ptPerPx();
    list = located.filter((i) => Math.hypot(i.pin[0] - p[0], i.pin[1] - p[1]) < tol);
    if (list.length) { const room = PV.roomAt(p); title = `${room ? room.name : '이 자리'} · ${list.length}장`; S.planSel = { floor: fl.key, p }; }
  }
  if (sp) {
    // a slab panel: its photos, and + 찍기 · + 앨범 onto the slab
    const c = centroid(sp.pts).map(r2), room = PV.roomAt(c);
    target = { floor: fl.key, mark: sp.mark || '슬래브', pin: c, members: [{ id: 'slab', mark: sp.mark || '', type: '슬래브', at: c }],
      room: room ? { code: room.code || '', name: room.name || '', type: room.type || '' } : null, grid: PV.gridOf(c) };
    // photos on this slab, and photos with no member whose pin stands on it
    const onIt = (i) => (i.members || []).some((r) => r.id === 'slab' && PV.slabAt(r.at) === sp);
    const loose = (i) => !(i.members || []).some((r) => typeof r.id === 'number' || r.id === 'slab') && PV.slabAt(i.pin) === sp;
    list = located.filter((i) => onIt(i) || loose(i));
    S.planSel = { floor: fl.key, slab: sp };
    title = `${sp.mark ? sp.mark + ' ' : ''}슬래브${room ? ' · ' + room.name : ''} · ${list.length ? `${list.length}장` : '사진 없음'}`;
  }
  const sh = $('#pSheet');
  if (!list.length && !target) {
    const room = PV.roomAt(p);
    S.planSel = null;
    sh.hidden = true;
    PV.refresh();
    if (room) toast(`${room.name}${room.code && room.code !== room.name ? ' · ' + room.code : ''} · ${PV.gridOf(p)}`);
    return;
  }
  list.sort((a, b) => b.ts - a.ts);
  $('#pSheetTitle').textContent = title;
  $('#pSheetList').replaceChildren(
    ...(target ? [el('button', { class: 'add', onclick: () => startTarget(target) }, '+ 찍기'), el('button', { class: 'add', onclick: () => importMedia(today(), false, target) }, '+ 앨범')] : []),
    ...list.map((it) => cellFor(it, { label: md(it.day), onClick: () => openViewer(it.id) })));
  sh.hidden = false;
  PV.refresh();
}

// ================================================================ issues tab
function renderIssues() {
  const f = S.issueFilter;
  $$('#iFilter button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.f === f)));
  const list = vis().filter((i) => i.issue && (f === 'all' || i.issue.status === f))
    .sort((a, b) => (f === 'open' ? a.ts - b.ts : b.ts - a.ts));
  $('#iList').replaceChildren(...list.map(issueRow));
  $('#iEmpty').hidden = list.length > 0;
}
function issueRow(it) {
  const fix = it.issue.fixId ? S.byId.get(it.issue.fixId) : null;
  const mt = memberText(it);
  return el('button', { class: 'row-item', onclick: () => openViewer(it.id) },
    cellFor(it, { tag: 'div', label: '' }),
    el('div', { class: 'txt' },
      el('b', {}, placeText(it) + (it.floor ? ` · ${floorLabel(it.floor)}` : '')),
      mt ? el('span', {}, mt) : null,
      it.memo ? el('span', { class: 'memo' }, it.memo) : null,
      el('small', {}, `${dayLabel(it.day)} ${timeOf(it.ts)}`),
      el('small', { class: it.issue.status === 'open' ? 'st-open' : 'st-done' }, issueText(it))),
    fix ? cellFor(fix, { tag: 'div', label: '' }) : null);
}
function updateBadge() {
  const n = vis().filter((i) => i.issue && i.issue.status === 'open').length;
  const b = $('#issueBadge');
  b.textContent = n > 99 ? '99+' : String(n);
  b.hidden = n === 0;
}

// ================================================================ export / backup
const CSV_HEAD = ['파일명', '날짜', '시간', '층', '실', '실 코드', '그리드', '부재', '구분', '이슈', '조치일', '짝 사진', '메모'];
function csvRow(it, fn, fileOf) {
  return [
    fn, it.day, timeOf(it.ts), it.tbm || it.doc ? '' : floorLabel(it.floor), it.room ? it.room.name : '', it.room ? it.room.code : '',
    it.grid || '', it.tbm || it.doc ? '' : (it.noMember ? '부재 없음' : memberText(it)),
    it.tbm ? 'TBM' : it.doc ? '문서' : it.fixOf ? '조치 후' : '', it.issue ? (it.issue.status === 'open' ? '미조치' : '조치 완료') : '',
    (it.issue && it.issue.fixedDay) || '',
    it.issue && it.issue.fixId ? '조치 후: ' + fileOf(it.issue.fixId) : it.fixOf ? '조치 전: ' + fileOf(it.fixOf) : '',
    it.memo || '',
  ];
}
async function exportItems(list) {
  list = list.filter((i) => !i.draft).sort((a, b) => a.ts - b.ts);
  if (!list.length) { toast('내보낼 사진이 없어요'); return; }
  const days = [...new Set(list.map((i) => i.day))].sort();
  const multi = days.length > 1;
  const fileName = uniqueNames(list);
  const fileOf = (id) => fileName.get(id) || (S.byId.get(id) ? nameOf(S.byId.get(id)) : '');
  const b = busy('내보내기 준비 중…');
  try {
    const entries = [], rows = [CSV_HEAD];
    for (const it of list) {
      const f = await db.get('files', it.id);
      if (!f) continue;
      const fn = fileName.get(it.id);
      entries.push({ name: (multi ? yymmdd(it.day) + '/' : '') + fn, blob: await outBlob(it, f.blob), date: new Date(it.ts) });
      rows.push(csvRow(it, fn, fileOf));
    }
    entries.push({ name: '사진목록.csv', text: csv(rows) });
    const zip = await makeZip(entries, (i, n) => b.set(`묶는 중… ${i}/${n}`), { windows: true });
    b.done();
    const zipName = `PHOTO_${yymmdd(days[0])}${multi ? '-' + yymmdd(days[days.length - 1]) : ''}.zip`; // ASCII: iPhone splits Korean file names on the way to Windows
    const r = await offerFile(zip, zipName, 'ZIP 준비 완료', `${entries.length - 1}개 · ${fmtBytes(zip.size)}\n"파일에 저장"을 고르면 폰에 저장돼요. 사진마다 찍은 날짜·시간이 들어 있어요.`);
    if (r === 'shared' || r === 'downloaded') markShared(list.map((i) => i.id));
  } catch (e) {
    b.done();
    alertBox('내보내지 못했어요', (e && e.message) || String(e));
  }
}
async function exportRange() {
  const r = await openDialog((box, close) => {
    const from = el('input', { type: 'date', value: today(), max: today() });
    const to = el('input', { type: 'date', value: today(), max: today() });
    const tbm = el('input', { type: 'checkbox', checked: true });
    const info = el('p', {});
    const pick = () => vis().filter((i) => i.day >= from.value && i.day <= to.value && (tbm.checked || !i.tbm));
    const upd = () => { info.textContent = `${pick().length}개`; };
    from.oninput = upd; to.oninput = upd; tbm.onchange = upd;
    upd();
    const quick = (label, a, z) => el('button', { class: 'btn small', onclick: () => { from.value = a; to.value = z; upd(); } }, label);
    const t = today(), wd = new Date(dayStart(t)).getDay();
    box.append(el('h3', {}, '기간 골라 내보내기'),
      el('div', { class: 'btns' }, quick('오늘', t, t), quick('이번 주', addDays(t, -((wd + 6) % 7)), t), quick('이번 달', t.slice(0, 8) + '01', t)),
      el('label', { class: 'form-row' }, '시작', from), el('label', { class: 'form-row' }, '끝', to),
      el('label', { class: 'opt' }, tbm, ' TBM 사진 넣기'), info,
      el('div', { class: 'd-actions' },
        el('button', { class: 'btn', onclick: () => close(null) }, '취소'),
        el('button', { class: 'btn primary', onclick: () => close(pick()) }, '내보내기')));
  });
  if (r) exportItems(r);
}

// send = only what was taken or changed since the last send, without the drawings: for another device (iPad) by AirDrop.
// A backup can hold only what is new since the last one (kept together with the earlier backup files; restoring them
// all at once puts everything back), and a big one is cut into ZIPs of 1GB at most (the share sheet and ZIP itself
// stop coping with several GB). Each part is a whole backup of its own photos.
const PART_MAX = () => window.__partMax || 1e9; // (tests make parts smaller)
async function makeBackup(send = false) {
  const all = vis();
  const last = send ? S.settings.lastSent || 0 : S.settings.lastBackup || 0;
  const newer = all.filter((i) => (i.mt || i.ts) > last);
  let items = send ? newer : all, onlyNew = send;
  const drawingsNew = !!(S.pkg && (S.pkg.importedAt || 0) > last);
  if (send && !items.length) { toast('지난번에 보낸 뒤로 새로 찍거나 고친 사진이 없어요', 2600); return; }
  if (!send && last && newer.length < all.length) {
    const d = new Date(last);
    const pick = await choose('백업', [
      { label: `새로 찍거나 고친 것만 (${newer.length}개)`, value: 'new', desc: `${d.getMonth() + 1}/${d.getDate()} 백업 뒤로 바뀐 것. 그때 백업 파일과 같이 보관하세요.` },
      { label: `전체 (${all.length}개)`, value: 'all', desc: '사진이 많으면 오래 걸리고 파일이 커요.' },
    ]);
    if (!pick) return;
    if (pick === 'new') {
      if (!newer.length && !drawingsNew) { toast('지난 백업 뒤로 새로 찍거나 고친 사진이 없어요', 2600); return; }
      items = newer; onlyNew = true;
    }
  }
  const withDrawings = !send && S.pkg && (!onlyNew || drawingsNew);
  const b = busy(send ? '보낼 파일 만드는 중…' : '백업 파일 만드는 중…');
  try {
    // what goes in, and how big each photo is with its thumbnail
    const units = [];
    let k = 0;
    for (const it of items) {
      const es = [];
      const f = await db.get('files', it.id);
      if (f) es.push({ name: `media/${it.id}.${extOf(it)}`, blob: f.blob, date: new Date(it.ts) });
      const t = await db.get('thumbs', it.id);
      if (t) es.push({ name: `thumbs/${it.id}.jpg`, blob: t.blob, date: new Date(it.ts) });
      units.push({ it, es, size: es.reduce((n, e) => n + e.blob.size, 0) });
      if (++k % 20 === 0) b.set(`백업 준비 중… ${k}/${items.length}`);
    }
    const drawings = [];
    if (withDrawings) {
      const fls = [];
      for (const f of S.floors) {
        const r = await getFloor(f.key);
        if (!r) continue;
        const { imgBlob, roomsBlob, ...rest } = r;
        fls.push(rest);
        drawings.push({ name: `drawings/${r.key}.webp`, blob: imgBlob });
        if (roomsBlob) drawings.push({ name: `drawings/${r.key}_rooms.png`, blob: roomsBlob });
      }
      drawings.push({ name: 'drawings/floors.json', text: JSON.stringify({ pkg: S.pkg, floors: fls }) });
      const pdf = await db.get('files', PDF_ID);
      if (pdf) drawings.push({ name: 'drawings/plan.pdf', blob: pdf.blob });
    }
    // cut into parts
    const parts = [[]];
    let size = drawings.reduce((n, e) => n + (e.blob ? e.blob.size : 0), 0);
    for (const u of units) {
      if (parts[parts.length - 1].length && size + u.size > PART_MAX()) { parts.push([]); size = 0; }
      parts[parts.length - 1].push(u);
      size += u.size;
    }
    // CRCs worked out before are kept (by file name and size), so the next backup does not read every file again
    const crcs = (await db.kvGet('crcs')) || {};
    const created = new Date().toISOString();
    const regs = { registers: await db.all('registers'), regItems: await db.all('regItems') };
    const day = yymmdd(today()), hm = timeOf(Date.now()).replace(':', '');
    let shared = 0;
    b.done();
    for (let pi = 0; pi < parts.length; pi++) {
      const its = parts[pi].map((u) => u.it);
      const meta = {
        format: 'fieldphoto-backup', version: 1, app: APP_VERSION, created, part: parts.length > 1 ? pi + 1 : undefined, parts: parts.length > 1 ? parts.length : undefined,
        kind: onlyNew && !send ? 'new' : undefined,
        pkg: S.pkg, settings: { ...S.settings, aiKey: undefined }, items: its, inPhotos: [...S.shared], toPC: [...(S.pc || [])], ...(pi === 0 ? regs : { registers: [], regItems: [] }),
      };
      const entries = [{ name: 'backup.json', text: JSON.stringify(meta) }, ...parts[pi].flatMap((u) => u.es), ...(pi === 0 ? drawings : [])];
      for (const e of entries) { const c = e.blob && crcs[e.name]; if (c && c[0] === e.blob.size) e.crc = c[1]; }
      const tag = parts.length > 1 ? ` (${pi + 1}/${parts.length})` : '';
      const bp = busy(`${send ? '보낼 파일' : '백업'} 묶는 중${tag}…`);
      const zip = await makeZip(entries, (i, n, bd, bt) => bp.set(`${send ? '보낼 파일' : '백업'} 묶는 중${tag}… ${bt ? Math.floor((bd / bt) * 100) : 0}%`));
      for (const e of entries) if (e.blob && e.crc != null) crcs[e.name] = [e.blob.size, e.crc];
      db.kvSet('crcs', crcs).catch(() => {});
      bp.done();
      const sfx = parts.length > 1 ? `_${pi + 1}of${parts.length}` : '';
      const r = send
        ? await offerFile(zip, `현장사진_보내기_${day}_${hm}${sfx}.zip`, `보낼 파일 준비 완료${tag}`,
          `새로 찍거나 고친 사진·영상 ${its.length}개 · ${fmtBytes(zip.size)}\n"파일에 저장" → iCloud Drive의 현장사진 폴더에 두세요. 아이패드 앱의 더보기 → '백업에서 복원'에서 그 폴더의 ZIP을 모두 고르면 새 것만 들어가요. 도면은 빠져 있어요(아이패드에 먼저 넣어 두세요).`)
        : await offerFile(zip, `현장사진_백업_${day}${onlyNew ? '_추가' : ''}${sfx}.zip`, `백업 파일 준비 완료${tag}`,
          `사진·영상 ${its.length}개 · ${fmtBytes(zip.size)}${pi === 0 && withDrawings ? ' · 도면 포함' : ''}\n"파일에 저장"으로 폰이나 PC에 보관하세요.` +
          (onlyNew ? '\n지난 백업 이후 것만 들어 있어요. 예전 백업 파일과 같이 두세요(복원할 때 모두 고르면 돼요).' : '') +
          (parts.length > 1 ? `\n백업이 커서 ${parts.length}개 파일로 나눴어요. 모두 저장해 주세요.` : ''));
      if (r !== 'shared' && r !== 'downloaded') break;
      shared++;
    }
    if (shared === parts.length) {
      if (send) S.settings.lastSent = Date.now(); else S.settings.lastBackup = Date.now();
      saveSettings();
      if (!send) renderCurrent();
    } else if (shared) {
      alertBox('백업을 다 저장하지 않았어요', `${parts.length}개 중 ${shared}개만 저장했어요. 백업을 다시 해 주세요.`);
    }
  } catch (e) {
    b.done();
    alertBox('백업하지 못했어요', (e && e.message) || String(e));
  }
}

// ---------------------------------------------------------------- phone storage: originals moved to iCloud Drive
// The originals go into a ZIP the user saves with "파일에 저장" (iCloud Drive); the phone keeps a small copy (long side
// 1600 px) to look at, share and print. Restoring that ZIP (백업에서 복원) puts the originals back, here or on the iPad.
// A web app cannot write to iCloud by itself, so this is one tap on the share sheet each time.
const KEEP_PX = 1600, MOVE_MAX = 400 * 1024 * 1024;
async function smallCopy(it, blob) {
  if (it.kind !== 'photo') return null;
  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = url; });
    const k = Math.min(1, KEEP_PX / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement('canvas');
    c.width = Math.round(img.naturalWidth * k);
    c.height = Math.round(img.naturalHeight * k);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    const j = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.82));
    const w = c.width, h = c.height;
    c.width = c.height = 1;
    return j ? withExif(j, it.ts, w, h) : null;
  } finally { URL.revokeObjectURL(url); }
}
async function moveOut() {
  const cut = await choose('어떤 사진의 원본을 옮길까요?', [
    { label: '일주일 지난 것', value: 7 }, { label: '사흘 지난 것', value: 3 }, { label: '오늘 것 빼고 전부', value: 1 }]);
  if (!cut) return;
  const before = dayOf(Date.now() - (cut - 1) * 86400e3);
  const cand = vis().filter((i) => !i.offloaded && i.day < before).sort((a, b) => a.ts - b.ts);
  if (!cand.length) { toast('옮길 원본이 없어요', 2400); return; }
  const b = busy('원본 묶는 중…');
  let zip, name, items = [];
  try {
    const entries = [], files = {};
    let total = 0;
    for (const it of cand) {
      const f = await db.get('files', it.id);
      if (!f || !f.blob) continue;
      if (items.length && total + f.blob.size > MOVE_MAX) break; // one ZIP at a time stays small enough for Safari
      total += f.blob.size;
      items.push(it);
      const path = `${it.day}/${nameOf(it)}`;
      files[it.id] = path;
      entries.push({ name: path, blob: f.blob, date: new Date(it.ts) });
      const t = await db.get('thumbs', it.id);
      if (t) entries.push({ name: `thumbs/${it.id}.jpg`, blob: t.blob, date: new Date(it.ts) });
    }
    if (!items.length) { b.done(); toast('옮길 원본이 없어요', 2400); return; }
    const meta = { format: 'fieldphoto-backup', version: 1, kind: 'originals', app: APP_VERSION, created: new Date().toISOString(), items, files };
    entries.unshift({ name: 'backup.json', text: JSON.stringify(meta) });
    markZip(meta);
    zip = await makeZip(entries, (i, n) => b.set(`원본 묶는 중… ${i}/${n}`));
    const d0 = yymmdd(items[0].day), d1 = yymmdd(items[items.length - 1].day);
    name = `현장사진_원본_${d0 === d1 ? d0 : d0 + '-' + d1}.zip`;
  } catch (e) {
    b.done();
    alertBox('원본을 묶지 못했어요', (e && e.message) || String(e));
    return;
  }
  b.done();
  const more = cand.length - items.length;
  const r = await offerFile(zip, name, '원본 ZIP 준비 완료',
    `사진·영상 ${items.length}개 · ${fmtBytes(zip.size)}${more ? `\n(${more}개는 다음에 한 번 더 옮겨요)` : ''}\n"파일에 저장" → iCloud Drive를 고르세요.`);
  if (r !== 'shared' && r !== 'downloaded') return;
  const ok = await confirmBox('iCloud Drive에 저장했나요?',
    `저장했으면 이 폰에서 원본 ${items.length}개를 비우고, 보기용 작은 사진만 남겨요(영상은 첫 장면만). 원본이 다시 필요하면 "${name}"을 백업에서 복원하세요.`, '원본 비우기');
  if (!ok) return;
  const b2 = busy('원본 비우는 중…');
  let n = 0;
  try {
    for (const it of items) {
      const cur = S.byId.get(it.id), f = await db.get('files', it.id);
      if (!cur || !f || !f.blob) continue;
      const small = await smallCopy(cur, f.blob).catch(() => null);
      // mt stays: moving the original out is not a change to send to the iPad
      const rec = { ...cur, offloaded: { at: Date.now(), zip: name, size: f.blob.size } };
      await db.saveItem(rec, small, null);
      if (!small) await db.del('files', it.id);
      remember(rec);
      if (++n % 10 === 0) b2.set(`원본 비우는 중… ${n}/${items.length}`);
    }
  } catch (e) {
    alertBox('일부만 비웠어요', `${n}개를 비웠어요. ${(e && e.message) || ''}`);
  } finally { b2.done(); }
  S.settings.lastMoveOut = Date.now();
  saveSettings();
  toast(`원본 ${n}개를 비웠어요`, 2600);
  renderCurrent();
}

// a ZIP is known by when it was made and what it holds. ZIPs made on this device, or already put in, are skipped
// when several are picked at once (the whole iCloud Drive folder can be picked every time).
const zipKey = (meta) => `${meta.created}|${(meta.items || []).length}${meta.part ? `|p${meta.part}` : ''}`;
function markZip(meta) {
  const a = (S.settings.zips || []).filter((k) => k !== zipKey(meta));
  a.push(zipKey(meta));
  S.settings.zips = a.slice(-300);
  saveSettings();
}
async function restoreMany(files) {
  const ok = await confirmBox('여러 파일 복원', `${files.length}개 파일을 차례로 넣어요. 이미 넣었거나 이 기기에서 만든 파일은 건너뛰고, 같은 사진은 더 나중에 고친 쪽을 남겨요.`, '복원');
  if (!ok) return;
  let done = 0, skip = 0, fail = 0;
  for (const f of [...files].sort((a, b) => a.name.localeCompare(b.name))) {
    const r = await restoreFrom(f, { many: true });
    if (r === 'skip') skip++; else if (r) done++; else fail++;
  }
  toast(`${done ? `${done}개 파일을 넣었어요` : '새로 넣을 파일이 없어요'}${skip ? ` · ${skip}개는 이미 넣은 것` : ''}${fail ? ` · ${fail}개 못 넣음` : ''}`, 3500);
}
async function restoreFrom(file, { many = false } = {}) {
  let z, meta;
  const b = busy('백업 파일 읽는 중…');
  try {
    z = await readZip(file);
    const j = z.get('backup.json');
    if (!j) throw new Error('backup.json이 없어요. 이 앱의 백업 파일인지 확인해 주세요.');
    meta = JSON.parse(await j.text());
    if (meta.format !== 'fieldphoto-backup') throw new Error('이 앱의 백업 파일이 아니에요.');
  } catch (e) {
    b.done();
    alertBox('복원하지 못했어요', (e && e.message) || String(e));
    return false;
  }
  b.done();
  if (many && (S.settings.zips || []).includes(zipKey(meta))) return 'skip';
  const items = (meta.items || []).filter((i) => !i.draft);
  const have = new Set(S.items.map((i) => i.id));
  const fresh = items.filter((i) => !have.has(i.id)).length;
  const withDrawings = z.has('drawings/floors.json') && !S.pkg;
  const ok = many || await confirmBox('백업에서 복원',
    `백업 안의 사진·영상 ${items.length}개 중 새로 넣을 것 ${fresh}개` +
    (items.length - fresh ? (meta.kind === 'originals' ? `, 이미 있는 ${items.length - fresh}개는 원본을 되돌려 놓아요` : `, 이미 있는 ${items.length - fresh}개는 더 나중에 고친 쪽을 남겨요`) : '') + '.' +
    (withDrawings ? '\n도면도 같이 넣어요.' : ''), '복원');
  if (!ok) return false;
  const b2 = busy(many ? `복원 중… ${file.name}` : '복원 중…');
  try {
    if (withDrawings) await restoreDrawings(z);
    let n = 0;
    const zips = new Map();
    // a backup made from broken copies (see repairStored) holds the whole older backup in each file
    const own = async (blob, name, type) => blob ? ((await unzipped(blob, name, type, zips).catch(() => null)) || ownCopy(blob, type)) : null;
    for (const it of items) {
      const mn = (meta.files && meta.files[it.id]) || `media/${it.id}.${extOf(it)}`, tn = `thumbs/${it.id}.jpg`;
      const cur = S.byId.get(it.id), mb = z.get(mn);
      if (cur && (cur.mt || cur.ts) > (it.mt || it.ts)) {
        // changed here since: keep this record, but take back an original that was moved out
        if (cur.offloaded && !it.offloaded && mb) { await db.saveItem({ ...cur, offloaded: null }, await own(mb, mn, it.mime || ''), null); dropThumb(it.id); }
        if (++n % 5 === 0) b2.set(`복원 중… ${n}/${items.length}`);
        continue;
      }
      // a small copy never replaces an original this device still has
      const keepOwn = it.offloaded && cur && !cur.offloaded;
      await db.saveItem({ ...it, draft: false, offloaded: keepOwn ? null : it.offloaded || null },
        keepOwn ? null : await own(mb, mn, it.mime || ''), await own(z.get(tn), tn, 'image/jpeg'));
      dropThumb(it.id);
      if (++n % 5 === 0) b2.set(`복원 중… ${n}/${items.length}`);
    }
    if (meta.settings) {
      if (meta.settings.calib != null) S.settings.calib = meta.settings.calib;
      if (meta.settings.capture) S.settings.capture = meta.settings.capture;
    }
    if (meta.kind !== 'originals') S.settings.lastBackup = Math.max(S.settings.lastBackup || 0, Date.parse(meta.created) || 0);
    if (Array.isArray(meta.inPhotos)) { for (const id of meta.inPhotos) S.shared.add(id); db.kvSet('inPhotos', [...S.shared]).catch(() => {}); }
    if (Array.isArray(meta.toPC)) { for (const id of meta.toPC) S.pc.add(id); db.kvSet('toPC', [...S.pc]).catch(() => {}); }
    saveSettings();
    setItems(await db.all('items'));
  } catch (e) {
    b2.done();
    alertBox('복원하다 멈췄어요', (e && e.message) || String(e));
    setItems(await db.all('items'));
    return false;
  }
  b2.done();
  markZip(meta);
  if (!many) toast(`복원했어요 (${items.length}개)`);
  return true;
}
async function restoreDrawings(z) {
  const j = JSON.parse(await z.get('drawings/floors.json').text());
  const recs = [], zips = new Map();
  const inner = (blob, name, type) => unzipped(blob, name, type, zips).catch(() => null);
  for (const f of j.floors) {
    const img = z.get(`drawings/${f.key}.webp`), rooms = z.get(`drawings/${f.key}_rooms.png`);
    if (!img) continue;
    recs.push({ ...f, imgBlob: (await inner(img, `drawings/${f.key}.webp`, 'image/webp')) || img,
      roomsBlob: rooms ? (await inner(rooms, `drawings/${f.key}_rooms.png`, 'image/png')) || rooms : null });
  }
  const pdf = z.get('drawings/plan.pdf');
  const { floors: _f, importedAt: _i, ...meta } = j.pkg || {};
  await installDrawings(meta, recs, pdf ? (await inner(pdf, 'drawings/plan.pdf', 'application/pdf')) || pdf : null);
}

// ================================================================ repair of restored files (1.4.3)
// Restores made with 1.4.2 and earlier were saved by the iPhone as the whole backup ZIP for every drawing,
// photo and thumbnail (see ownCopy). They looked fine until the app was opened again. Each broken copy still
// holds that whole backup, so the right file is taken back out of it.
// blob: a stored file. Returns its proper content if it turned out to be a backup ZIP, otherwise null.
async function unzipped(blob, name, type, zips) {
  if (!blob) return null;
  let cur = blob, found = false;
  for (let depth = 0; depth < 3; depth++) { // a backup made from broken copies holds them one level deeper
    const head = await headOf(cur, 30);
    if (!isZipHead(head)) break;
    const key = head.join(',');
    let z = zips.get(key);
    if (!z) { z = await readZip(await ownCopy(cur, 'application/zip')); zips.set(key, z); }
    const e = z.get(name);
    if (!e) throw new Error(name + ' 없음');
    cur = e; found = true;
  }
  return found ? ownCopy(cur, type) : null;
}
async function repairStored(items) {
  const zips = new Map();
  let fixed = 0, failed = 0, b = null;
  const fix = async (blob, name, type) => {
    try {
      const head = blob ? await headOf(blob) : null;
      if (!head || !isZipHead(head)) return null;
      if (!b) {
        b = busy('저장된 도면·사진을 고치는 중…');
        const tip = document.querySelector('#splash .splash-tip');
        if (tip) tip.textContent = '저장된 도면·사진을 고치는 중…';
      }
      const r = await unzipped(blob, name, type, zips);
      if (r) fixed++;
      return r;
    } catch (e) { failed++; return null; }
  };
  try {
    for (const f of await db.all('floors')) {
      const img = await fix(f.imgBlob, `drawings/${f.key}.webp`, 'image/webp');
      const rooms = await fix(f.roomsBlob, `drawings/${f.key}_rooms.png`, 'image/png');
      // the other picture of the record is copied too: re-saving a Blob read back from storage breaks it on iPhone
      if (img || rooms) await db.put('floors', { ...f, imgBlob: img || await ownCopy(f.imgBlob), roomsBlob: rooms || (f.roomsBlob ? await ownCopy(f.roomsBlob) : null) });
    }
    const pdf = await db.get('files', PDF_ID);
    const p = pdf && await fix(pdf.blob, 'drawings/plan.pdf', 'application/pdf');
    if (p) await db.put('files', { id: PDF_ID, blob: p });
    for (const it of items) {
      const f = await db.get('files', it.id);
      const m = f && await fix(f.blob, `media/${it.id}.${extOf(it)}`, it.mime || f.blob.type);
      if (m) await db.put('files', { id: it.id, blob: m });
      const t = await db.get('thumbs', it.id);
      const tb = t && await fix(t.blob, `thumbs/${it.id}.jpg`, 'image/jpeg');
      if (tb) await db.put('thumbs', { id: it.id, blob: tb });
      if (m || tb) dropThumb(it.id);
    }
  } finally {
    if (b) b.done();
  }
  if (fixed) { S.floorCache.clear(); PV.resetPdf(); }
  return { fixed, failed };
}
function repairNotice(r) {
  if (r.failed) alertBox('일부 파일을 고치지 못했어요',
    `도면·사진 파일 ${r.failed}개를 읽지 못했어요.\n더보기 → '도면 파일 가져오기'로 도면 파일을 다시 넣고, '백업 파일에서 복원'으로 백업을 다시 넣어 주세요.`);
  else if (r.fixed) toast(`도면·사진 파일 ${r.fixed}개를 고쳤어요`, 3500);
}

// ================================================================ drawing package
function b64ToBytes(b64) {
  const bin = atob(b64);
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u;
}
function dataUriToBlob(uri) {
  const m = /^data:([^;,]+)?(;base64)?,/.exec(uri || '');
  if (!m) throw new Error('도면 그림 정보가 깨졌어요');
  const body = uri.slice(m[0].length);
  const bytes = m[2] ? b64ToBytes(body) : new TextEncoder().encode(decodeURIComponent(body));
  return new Blob([bytes], { type: m[1] || 'application/octet-stream' });
}
// When a floor's new drawing sits differently on the page (another print, another origin), every photo's place on it
// is moved by the same amount: the grid lines (X1, Y3 …) are in both drawings, so old → new is fitted from them.
function fitAxis(A = {}, B = {}) {
  const ks = Object.keys(A).filter((k) => typeof A[k] === 'number' && typeof B[k] === 'number');
  if (ks.length < 2) return null;
  const n = ks.length, mx = ks.reduce((t, k) => t + A[k], 0) / n, my = ks.reduce((t, k) => t + B[k], 0) / n;
  let sxx = 0, sxy = 0;
  for (const k of ks) { sxx += (A[k] - mx) ** 2; sxy += (A[k] - mx) * (B[k] - my); }
  if (!sxx) return null;
  const a = sxy / sxx;
  return [a, my - a * mx];
}
async function gridShifts(recs) {
  const T = {};
  for (const nf of recs) {
    const of = await db.get('floors', nf.key);
    if (!of || !of.grid || !nf.grid) continue;
    const fx = fitAxis(of.grid.x, nf.grid.x), fy = fitAxis(of.grid.y, nf.grid.y);
    if (!fx || !fy) continue;
    if (Math.abs(fx[0] - 1) < 1e-3 && Math.abs(fx[1]) < 0.3 && Math.abs(fy[0] - 1) < 1e-3 && Math.abs(fy[1]) < 0.3) continue; // same place
    T[nf.key] = { fx, fy };
  }
  return T;
}
function moveItem(it, { fx, fy }) {
  const P = (p) => (p ? [r2(fx[0] * p[0] + fx[1]), r2(fy[0] * p[1] + fy[1])] : p);
  const out = { ...it, pin: P(it.pin), members: (it.members || []).map((r) => ({ ...r, at: P(r.at), ...(r.c ? { c: P(r.c) } : {}) })) };
  if (it.area) { const a = P([it.area[0], it.area[1]]), b = P([it.area[2], it.area[3]]); out.area = [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])]; }
  if (it.fan && typeof it.fan.r === 'number') out.fan = { ...it.fan, r: r3(it.fan.r * Math.abs(fx[0])) };
  return out;
}

// when drawings are replaced, photos keep pointing at the same members (matched by mark and place)
function remapItems(recs, moved = new Map()) {
  const changed = [];
  const roomKey = (r) => (r ? `${r.code || ''}|${r.name || ''}` : '');
  for (const it0 of S.items) {
    let it = moved.get(it0.id) || it0;
    const nf = it.floor ? recs.find((f) => f.key === it.floor) : null;
    // the room under the photo, from the new drawing's room map
    if (nf && it.pin) {
      const room = PV.roomAt(it.area ? areaMid(it.area) : it.pin, nf);
      const nr = room ? { code: room.code || '', name: room.name || '', type: room.type || '' } : null;
      if (roomKey(nr) !== roomKey(it.room)) it = { ...it, room: nr };
    }
    if (!it.floor || !it.members || !it.members.some((r) => typeof r.id === 'number')) { if (it !== it0) changed.push(it); continue; }
    if (!nf) { if (it !== it0) changed.push(it); continue; }
    const byId = new Map(nf.members.map((m) => [m.id, m]));
    let ch = false;
    const members = it.members.map((r) => {
      if (typeof r.id !== 'number') return r;
      const c = r.c || r.at;
      const cur = byId.get(r.id);
      if (cur && cur.mark === r.mark && c && Math.hypot(centroid(cur.pts)[0] - c[0], centroid(cur.pts)[1] - c[1]) < 3) return r;
      let best = null, bd = 15;
      for (const m of nf.members) {
        if (m.mark !== r.mark || m.type !== r.type) continue;
        const q = centroid(m.pts), d = Math.hypot(q[0] - c[0], q[1] - c[1]);
        if (d < bd) { bd = d; best = m; }
      }
      if (!best) { bd = 2; for (const m of nf.members) { if (m.type !== r.type) continue; const d = polyDist(c, m.pts); if (d < bd) { bd = d; best = m; } } }
      ch = true;
      return best ? { ...r, id: best.id, mark: best.mark || r.mark, c: centroid(best.pts).map(r2) } : { ...r, id: 'gone' };
    });
    if (ch || it !== it0) changed.push({ ...it, members });
  }
  return changed;
}
async function installDrawings(meta, recs, pdfBlob) {
  if (!recs.length) throw new Error('도면 층 정보가 없어요');
  // room outlines fixed by hand on this phone stay, unless the new file already carries them (roomBaked)
  let kept = 0;
  for (const o of await db.all('floors')) {
    if (!o.roomEdited || !o.roomPolys) continue;
    const r = recs.find((x) => x.key === o.key);
    if (!r || (r.roomBaked && r.roomBaked >= o.roomEdited)) continue;
    Object.assign(r, { roomPolys: o.roomPolys, rooms: o.rooms, roomEdited: o.roomEdited, roomPolysOrig: r.roomPolys || null, roomsOrig: r.rooms });
    kept++;
  }
  if (kept) setTimeout(() => toast(`직접 고친 실 경계(${kept}개 층)는 그대로 뒀어요`, 2600), 600);
  const moved = new Map();
  if (S.pkg) {
    const T = await gridShifts(recs);
    for (const it of S.items) if (it.floor && T[it.floor] && it.pin) moved.set(it.id, moveItem(it, T[it.floor]));
  }
  const changed = S.pkg ? remapItems(recs, moved) : [];
  const own = [];
  for (const r of recs) own.push({ ...r, imgBlob: await ownCopy(r.imgBlob, 'image/webp'), roomsBlob: r.roomsBlob ? await ownCopy(r.roomsBlob, 'image/png') : null });
  await db.clear('floors');
  await db.putMany('floors', own);
  if (pdfBlob) await db.put('files', { id: PDF_ID, blob: await ownCopy(pdfBlob, 'application/pdf') });
  if (changed.length) await putRecords(changed);
  const pkg = { ...meta, floors: recs.map((r) => ({ key: r.key, label: r.label, sheet: r.sheet })), importedAt: Date.now() };
  await db.kvSet('pkg', pkg);
  S.floorCache.clear();
  planCtx = null;
  for (const k of Object.keys(planViews)) delete planViews[k];
  await PV.setFloor(null);
  PV.resetPdf();
  applyPkg(pkg);
}
async function importPackage(file) {
  const b = busy('도면 파일 읽는 중…');
  try {
    const p = JSON.parse(await file.text());
    if (p.format === 'fieldphoto-rooms') {
      // a 실 경계 file from 실 고치기 on another device (a computer): only the room outlines change
      if (!S.pkg) throw new Error('도면 파일을 먼저 넣어 주세요.');
      const n = await applyRoomsFile(p);
      S.floorCache.clear();
      for (const g of p.floors) await refitRooms(g.key);
      b.done();
      if (S.tab === 'plan') renderPlanTab();
      toast(`${n}개 층의 실 경계를 가져왔어요`, 2400);
      return true;
    }
    if (p.format !== 'fieldphoto-drawings' || !Array.isArray(p.floors) || !p.floors.length) throw new Error('이 앱의 도면 파일이 아니에요.');
    b.set('도면 정리 중…');
    const recs = p.floors.map((f) => {
      const { img, roomsImg, ...rest } = f;
      return { ...rest, imgBlob: dataUriToBlob(img), roomsBlob: roomsImg ? dataUriToBlob(roomsImg) : null };
    });
    const pdf = p.pdf ? new Blob([b64ToBytes(p.pdf)], { type: 'application/pdf' }) : null;
    const { floors: _f, pdf: _p, ...meta } = p;
    await installDrawings(meta, recs, pdf);
    b.done();
    toast(`도면을 넣었어요 (${recs.length}개 층)`);
    return true;
  } catch (e) {
    b.done();
    alertBox('도면을 넣지 못했어요', (e && e.message) || String(e));
    return false;
  }
}
function applyPkg(pkg) {
  S.pkg = pkg;
  S.floors = pkg.floors || [];
  if (!S.floors.some((f) => f.key === S.settings.capFloor)) { S.settings.capFloor = S.floors.length ? S.floors[0].key : null; saveSettings(); }
  if (!S.floors.some((f) => f.key === S.planFloor)) S.planFloor = null;
}

// ================================================================ more tab
async function calibrate() {
  const okPerm = await sensors.requestPermission();
  if (!okPerm) {
    alertBox('나침반을 쓸 수 없어요', '휴대폰 설정에서 동작 및 방향 접근을 허용한 뒤 다시 해 주세요.');
    return;
  }
  const floor = S.settings.capFloor;
  let pin = null, tgt = null, hd = null;
  const res = await openDialog((box, close) => {
    const msg = el('p', {}, '1단계: 지금 서 있는 곳을 도면에서 누르세요.');
    const live = el('p', { class: 'cal-note' }, '나침반 값을 기다리는 중…');
    const host = el('div', { class: 'd-plan' });
    const okBtn = el('button', { class: 'btn primary', disabled: true, onclick: () => close({ pin, tgt, hd }) }, '맞추기');
    const timer = setInterval(() => {
      if (!box.isConnected || !box.contains(live)) { clearInterval(timer); return; }
      live.textContent = sensors.heading == null ? '나침반 값을 기다리는 중…'
        : `지금 나침반 ${Math.round(sensors.heading)}°` + (sensors.headingAcc != null && sensors.headingAcc >= 0 ? ` (오차 ±${Math.round(sensors.headingAcc)}°)` : '');
    }, 300);
    box.append(el('h3', {}, `나침반 방향 맞추기 · ${floorLabel(floor)}`), msg, host, live,
      el('div', { class: 'd-actions' }, el('button', { class: 'btn', onclick: () => close(null) }, '취소'), okBtn));
    requestAnimationFrame(() => usePlan({
      name: 'cal', host, floor,
      onTap: (p) => {
        if (!pin || tgt) {
          pin = p; tgt = null; hd = null; okBtn.disabled = true;
          msg.textContent = '2단계: 폰을 세워 카메라가 보이는 기둥(또는 벽 모서리)을 정확히 향하게 들고, 도면에서 그 기둥을 누르세요.';
        } else {
          tgt = p; hd = sensors.heading; okBtn.disabled = hd == null;
          msg.textContent = hd == null ? '나침반 값이 아직 없어요. 잠시 뒤 기둥을 다시 눌러 주세요.' : '"맞추기"를 누르면 저장돼요. 다시 하려면 서 있는 곳부터 다시 누르세요.';
          if (hd == null) tgt = null;
        }
        PV.refresh();
      },
      drawDynamic: (g, px) => {
        if (pin && tgt) svg('line', { x1: pin[0], y1: pin[1], x2: tgt[0], y2: tgt[1], class: 'cal-line', 'stroke-width': 2.5 * px }, g);
        if (tgt) svg('circle', { cx: tgt[0], cy: tgt[1], r: 9 * px, class: 'tgt', 'stroke-width': 2.5 * px }, g);
        if (pin) pinMark(g, pin, px, 'pin');
      },
    }));
  }, { dismiss: false });
  restorePlan();
  if (!res || !res.pin || !res.tgt || res.hd == null) return;
  const theta = Math.atan2(res.tgt[1] - res.pin[1], res.tgt[0] - res.pin[0]);
  S.settings.calib = calibFor(theta, res.hd, north());
  saveSettings();
  toast(`나침반 보정 ${S.settings.calib > 0 ? '+' : ''}${S.settings.calib}°`);
  renderMore();
}

async function wipeData() {
  const n = vis().length;
  if (!(await confirmBox('사진·기록 모두 지우기', `이 폰에 저장된 사진·영상 ${n}개와 기록이 모두 지워져요. 도면은 남아요.\n백업이 없으면 되돌릴 수 없어요.`, '다음', true))) return;
  if (!(await confirmBox('정말 지울까요?', `${n}개를 지워요.`, '모두 지우기', true))) return;
  const b = busy('지우는 중…');
  try {
    for (const it of [...S.items]) { await db.deleteItem(it.id); dropThumb(it.id); }
    await db.clear('registers');
    await db.clear('regItems');
    await db.kvSet('lastSetup', null);
    S.lastSetup = null;
    S.shared = new Set();
    await db.kvSet('inPhotos', []);
    S.pc = new Set();
    await db.kvSet('toPC', []);
    setItems([]);
  } finally { b.done(); }
  toast('모두 지웠어요');
  renderCurrent();
}

async function renderMore() {
  const body = $('#moreBody');
  const group = (title, ...kids) => el('div', { class: 'more-group' }, el('h3', {}, title), ...kids);
  const btns = (...b) => el('div', { class: 'btns' }, ...b);
  const btn = (label, fn, cls = '') => el('button', { class: 'btn small ' + cls, onclick: fn }, label);
  const items = vis();
  const parts = [];
  if (S.pkg) {
    parts.push(group('도면',
      el('p', {}, S.pkg.project || ''),
      el('p', {}, `${S.pkg.source || ''}`),
      el('p', {}, `층: ${S.floors.map((f) => floorShort(f.key)).join(', ')} · 도면 파일 ${S.pkg.created || ''}`),
      btns(btn('도면 파일 다시 가져오기', async () => { const [f] = await pickFiles(); if (f && (await importPackage(f))) renderMore(); }))));
  }
  const seg = el('div', { class: 'seg' },
    ...[['app', '앱 카메라'], ['native', '기본 카메라']].map(([v, l]) => el('button', {
      'aria-pressed': String(S.settings.capture === v),
      onclick: () => { S.settings.capture = v; saveSettings(); renderMore(); },
    }, l)));
  // which back cameras Safari shows (if 0.5× is missing, this says why)
  const camList = el('p', { class: 'muted' }, '');
  navigator.mediaDevices && navigator.mediaDevices.enumerateDevices().then((ds) => {
    const n = ds.filter((d) => d.kind === 'videoinput' && d.label).map((d) => d.label);
    camList.textContent = n.length ? `사파리가 보여주는 카메라: ${n.join(', ')}` : '';
  }).catch(() => {});
  parts.push(group('촬영 방식',
    el('p', {}, '앱 카메라: 찍자마자 도면이 떠서 빨라요. 기본 카메라: 아이폰 카메라 앱 그대로이고 음량 버튼으로 찍을 수 있어요.'),
    el('p', {}, '앱 카메라는 아이폰이 앱을 열 때마다 카메라 허용을 물어봐요(아이폰이 홈 화면 앱의 허용을 기억하지 않아요). 기본 카메라는 묻지 않아요.'),
    seg, camList));
  const hasSensor = sensors.heading != null;
  const labs = tbmLabels();
  parts.push(group('TBM 사진 이름',
    el('p', {}, `공종: ${labs.join(', ')}. TBM 찍을 때 위의 공종 키를 고르면 "${yymmdd(today())} ${labs[0]}", "${yymmdd(today())} ${labs[0]}_2"처럼 공종마다 따로 번호가 붙어요.`),
    btns(btn('바꾸기', async () => {
      const t = await promptText('TBM 공종', labs.join(', '), { placeholder: '예: 건축, 안전, 전기', multiline: false, hint: '쉼표로 나눠 적어요. 첫 번째가 기본이에요.' });
      if (t === null || !t.trim()) return;
      S.settings.tbmLabels = [...new Set(t.split(/[,，、]/).map((x) => x.trim()).filter(Boolean))];
      S.names = null;
      saveSettings();
      renderMore();
      renderCurrent();
    }))));
  const placeOn = S.settings.placeOn !== false;
  parts.push(group('사진에 쓰는 글',
    el('p', {}, '공유하는 사진에 메모와 함께 위치(층 · 실 · 부재)를 써요. 번호 사진(…_01)은 번호 메모만 써요. 사진 보기에서 글을 끌어 옮기거나 사진마다 숨길 수 있어요.'),
    el('div', { class: 'seg' }, ...[[true, '위치도 쓰기'], [false, '메모만']].map(([v, l]) => el('button', {
      'aria-pressed': String(placeOn === v), onclick: () => { S.settings.placeOn = v; saveSettings(); renderMore(); },
    }, l)))));
  parts.push(group('나침반',
    el('p', {}, hasSensor ? `지금 나침반 ${Math.round(sensors.heading)}°` : '나침반 값이 아직 없어요. "센서 켜기"를 눌러 허용해 주세요.'),
    el('p', {}, `보정값 ${S.settings.calib > 0 ? '+' : ''}${S.settings.calib || 0}° · 부재 없이 찍을 때 방향을 정하는 데 써요. 철골·철근 가까이에서는 틀릴 수 있어요.`),
    btns(btn('센서 켜기', async () => { const ok = await sensors.requestPermission(); toast(ok ? '센서를 켰어요' : '센서 권한이 없어요'); setTimeout(renderMore, 600); }),
      btn('방향 맞추기', calibrate),
      S.settings.calib ? btn('보정 지우기', () => { S.settings.calib = 0; saveSettings(); renderMore(); }) : null)));
  parts.push(group('내보내기',
    el('p', {}, '고른 기간의 사진을 정해진 이름으로 바꿔 ZIP 하나로 묶어요. 사진목록.csv(엑셀)가 같이 들어가요.'),
    btns(btn('기간 골라 내보내기', exportRange))));
  const last = S.settings.lastBackup;
  const aiKey = S.settings.aiKey || '';
  parts.push(group('AI 연결',
    el('p', {}, "메모나 보낼 글에서 'AI로 다듬기'를 누를 때만, 그 글(위치 한 줄 포함)이 Claude(Anthropic) 서버로 가요. 사진·도면·현장 이름은 가지 않아요. 키는 이 폰에만 있고 백업에 들어가지 않아요."),
    el('p', { id: 'aiState' }, aiKey ? `연결됨 · 키 끝자리 ${aiKey.slice(-4)}` : '아직 키가 없어요.'),
    S.settings.aiStyle ? el('p', {}, `내 지시: ${S.settings.aiStyle}`) : null,
    btns(
      btn(aiKey ? '키 바꾸기' : '키 넣기', async () => {
        const t = await promptText('Claude API 키', '', { placeholder: 'sk-ant-…', multiline: false, secret: true, hint: 'platform.claude.com에서 만든 API 키를 붙여 넣어요.' });
        if (t === null || !t.trim()) return;
        S.settings.aiKey = t.trim();
        saveSettings();
        renderMore();
      }),
      aiKey ? btn('연결 확인', async () => {
        const b = busy('AI에 물어보는 중…');
        try { await askAI(aiKey, 'ping', 'ok'); toast('AI와 연결됐어요'); } catch (e) { toast(aiErrorText(e), 3200); } finally { b.done(); }
      }) : null,
      btn('말투 지시', async () => {
        const t = await promptText('AI에게 줄 지시', S.settings.aiStyle || '', { placeholder: '예: 끝에 "확인 부탁드립니다"를 붙여줘', hint: '다듬을 때마다 같이 전해요. 비워 두면 기본 말투예요.' });
        if (t === null) return;
        S.settings.aiStyle = t;
        saveSettings();
        renderMore();
      }),
      aiKey ? btn('키 지우기', async () => {
        if (!(await confirmBox('AI 키를 지울까요?', '이 폰에서 키만 지워요. 사진과 메모는 그대로예요.', '지우기', true))) return;
        delete S.settings.aiKey;
        saveSettings();
        renderMore();
      }, 'danger') : null)));
  parts.push(group('백업',
    el('p', {}, last ? `마지막 백업 ${dayLabel(dayOf(last))} ${timeOf(last)}` : '아직 백업한 적이 없어요.'),
    el('p', {}, '사진·기록·도면을 ZIP으로 묶어요. 두 번째부터는 지난 백업 뒤로 바뀐 것만 묶을 수도 있어요. 폰을 바꾸거나 앱을 지울 때 이 파일들을 한꺼번에 골라 되살려요.'),
    btns(btn('백업 파일 만들기', () => makeBackup(), 'primary'),
      btn('백업에서 복원', async () => {
        const fs = await pickFiles({ accept: '.zip,application/zip', multiple: true });
        if (!fs.length) return;
        if (fs.length > 1) await restoreMany(fs);
        else await restoreFrom(fs[0]);
        renderCurrent();
      }))));
  const sent = S.settings.lastSent;
  parts.push(group('아이패드와 맞추기 (iCloud Drive)',
    el('p', {}, '보내는 쪽: "새 것만 보내기" → 공유 · 저장 → 파일에 저장 → iCloud Drive의 같은 폴더(예: 현장사진). 받는 쪽: "백업에서 복원"에서 그 폴더의 ZIP을 모두 고르면, 이미 넣은 것과 그 기기에서 만든 것은 건너뛰고 새 것만 들어가요. 아이패드에서 고친 것도 같은 방법으로 아이폰에 넣을 수 있어요.'),
    el('p', {}, sent ? `마지막으로 보낸 때 ${dayLabel(dayOf(sent))} ${timeOf(sent)}` : '아직 보낸 적이 없어요.'),
    btns(btn('새 것만 보내기', () => makeBackup(true)))));
  const storage = el('p', {}, '확인 중…');
  const moved = items.filter((i) => i.offloaded).length;
  parts.push(group('저장 공간', el('p', {}, `사진·영상 ${items.length}개${moved ? ` · 원본을 iCloud로 옮긴 것 ${moved}개` : ''}`), storage,
    el('p', {}, '폰 공간이 모자라면 지난 사진의 원본을 ZIP으로 묶어 iCloud Drive에 저장하고, 폰에는 보기용 작은 사진만 남길 수 있어요. 기록·위치·이슈는 그대로예요. 원본이 다시 필요하면 그 ZIP을 "백업에서 복원"으로 넣으면 돼요(아이패드도 같아요).'),
    btns(btn('원본 iCloud로 옮기기', moveOut))));
  parts.push(group('지우기',
    el('p', {}, '이 폰에 저장된 사진·영상·기록을 모두 지워요. 도면은 남아요.'),
    btns(btn('사진·기록 모두 지우기', wipeData, 'danger'))));
  parts.push(group('앱 정보',
    el('p', {}, `현장 사진 ${APP_VERSION} (${APP_DATE}) · 사진과 기록은 이 폰에만 저장되고, 어디로도 보내지 않아요.`),
    btns(btn('업데이트 확인', async () => {
      if (!S.swReg) { toast('오프라인 설치가 아직 안 됐어요'); return; }
      try { await S.swReg.update(); toast('확인했어요. 새 버전이 있으면 다음에 열 때 바뀌어요.', 2600); } catch (e) { toast('인터넷 연결을 확인해 주세요'); }
    }))));
  body.replaceChildren(...parts);
  const est = await db.estimate();
  let persisted = false;
  try { persisted = navigator.storage && navigator.storage.persisted ? await navigator.storage.persisted() : false; } catch (e) { /* unknown */ }
  storage.textContent = (est ? `쓰는 공간 ${fmtBytes(est.usage || 0)} / 쓸 수 있는 공간 ${fmtBytes(est.quota || 0)}` : '공간 정보를 알 수 없어요') +
    (persisted ? ' · 자동으로 지워지지 않게 보호돼요' : '');
}

// ================================================================ tabs and wiring
// The status bar is a solid strip above the app (see index.html); it takes the colour of the screen below it.
function setStatusColor(t) {
  const m = document.querySelector('meta[name="theme-color"]');
  if (!m) return;
  const panel = getComputedStyle(document.documentElement).getPropertyValue('--panel').trim() || '#ffffff';
  m.setAttribute('content', t === 'camera' ? '#000000' : panel);
}
function saveResume() {
  if (!S.pkg) return;
  try {
    const box = sheetsState();
    const sc = $(`.screen[data-tab="${S.tab}"] .scroll`);
    localStorage.setItem(RESUME_KEY, JSON.stringify({
      t: Date.now(), v: APP_VERSION, tab: S.tab, day: S.day, planFloor: S.planFloor, issueFilter: S.issueFilter,
      scroll: sc ? Math.round(sc.scrollTop) : 0, sheetItem: C.open && C.item ? C.item.id : null, box,
    }));
  } catch (e) { /* private mode or full: just start fresh next time */ }
}
function showTab(t) {
  const prev = S.tab;
  setStatusColor(t);
  S.tab = t;
  $$('.screen').forEach((s) => s.classList.toggle('on', s.dataset.tab === t));
  $$('#tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === t));
  if (prev === 'camera' && t !== 'camera') scheduleCamStop();
  if (prev !== t && (prev === 'camera' || t === 'camera')) scanLoop();
  // TBM shots are taken in one go: leaving the camera ends TBM mode, so it does not greet you next time
  if (t !== 'camera' && S.mode === 'tbm') { S.mode = 'normal'; renderCamBanner(); }
  if (t !== 'camera' && S.mode === 'target') endTarget();
  if (t !== 'camera' && cam.recording) finishRecording(); // leaving the camera ends the video
  if (t !== 'days' && D.selecting) { D.selecting = false; D.sel.clear(); }
  if (t === 'days' && prev === 'days') S.day = today();
  placeToast();
  if (t === 'camera') { renderCamTop(); startCamera(); }
  else if (t === 'plan') renderPlanTab();
  else if (t === 'days') renderDays();
  else if (t === 'issues') renderIssues();
  else if (t === 'box') renderSheets();
  else if (t === 'more') renderMore();
  if (prev !== t) saveResume();
}
// on the camera screen a message shows over the lens keys: not over the picture being framed, not over the shutter
function placeToast() {
  const lens = $('#camLens'), deck = $('.cam-deck'), root = document.documentElement;
  if (S.tab !== 'camera' || !deck || !deck.offsetHeight) { root.style.removeProperty('--toast-b'); return; }
  const r = lens && lens.offsetHeight ? lens.getBoundingClientRect() : null;
  const b = r ? window.innerHeight - r.bottom + Math.max(0, (r.height - 40) / 2) : window.innerHeight - deck.getBoundingClientRect().top - 52;
  root.style.setProperty('--toast-b', `${Math.round(b)}px`);
}
function renderCurrent() {
  updateBadge();
  if (S.planSel && !vis().some((i) => i.floor === S.planSel.floor && i.pin)) { S.planSel = null; $('#pSheet').hidden = true; }
  if (S.tab === 'days') renderDays();
  else if (S.tab === 'issues') renderIssues();
  else if (S.tab === 'camera') renderCamTop();
  else if (S.tab === 'more') renderMore();
  else if (S.tab === 'plan') {
    renderPlanChips();
    if (planCtx && planCtx.name === 'tab') PV.refresh();
  }
  if (!$('#viewer').hidden && V.item) {
    if (S.byId.has(V.item.id)) renderViewer(false); else closeViewer();
  }
}

function bindUI() {
  $$('#tabs button').forEach((b) => { b.onclick = () => showTab(b.dataset.tab); });
  // camera
  $('#camShutter').onclick = onShutter;
  bindCamPinch();
  // the first tap on the camera screen asks for the motion sensors, so they already run at the first photo
  // (not the 기본 카메라 key: iPhone shows one system window at a time)
  $('#scr-camera').addEventListener('click', (e) => { if (!sensors.asked && !e.target.closest('#camNative')) sensors.requestPermission(); }, { capture: true });
  $('#camNative').onclick = () => (cam.recording ? togglePause() : shootNative('any'));
  $('#camVideoBtn').onclick = () => toggleRecord();
  $('#camScan').onclick = () => { S.scan = !S.scan; renderCamScan(); scanLoop(); if (S.scan) toast('종이 전체가 보이게 찍어 주세요'); };
  $('#camFloor').onclick = async () => {
    const k = await chooseFloor(S.settings.capFloor);
    if (k) { S.settings.capFloor = k; saveSettings(); renderCamTop(); }
  };
  // sheet
  $('#shClose').onclick = discardSheet;
  $('#shFloor').onclick = async () => {
    const k = await chooseFloor(C.floor);
    if (!k || k === C.floor) return;
    Object.assign(C, { floor: k, ghost: null, pin: null, members: [], manualDir: null, area: null, step: 'pin' });
    renderSheet();
    C.ready = usePlan(sheetCtx(false));
  };
  $('#shMem').onclick = () => { adoptGhost(); Object.assign(C, { noMember: false, areaMode: false, area: null, manualDir: null }); renderSheet(); PV.refresh(); };
  $('#shArea').onclick = () => { adoptGhost(); Object.assign(C, { noMember: true, areaMode: true, members: [], manualDir: null }); renderSheet(); PV.refresh(); };
  $('#shNoMem').onclick = () => { adoptGhost(); Object.assign(C, { noMember: true, areaMode: false, area: null, members: [] }); renderSheet(); PV.refresh(); };
  $('#shIssue').onclick = () => { C.issue = !C.issue; renderSheet(); };
  $('#shMove').onclick = () => {
    if (C.ghost) adoptGhost();
    else if (C.pin) C.step = C.step === 'pin' ? 'member' : 'pin';
    renderSheet();
    PV.refresh();
  };
  $('#shMemo').onclick = async () => {
    const t = await memoBox(C.memo);
    if (t !== null) { C.memo = t; renderSheet(); }
  };
  $('#shLater').onclick = () => finishSheet(true);
  $('#shSave').onclick = () => finishSheet(false);
  // viewer
  $('#vClose').onclick = closeViewer;
  $('#vDelete').onclick = async () => {
    const it = V.item;
    if (!it) return;
    if (!(await confirmBox('이 사진을 지울까요?', `${nameOf(it)}\n지우면 되돌릴 수 없어요.`, '지우기', true))) return;
    await removeItem(it.id);
    closeViewer();
    toast('지웠어요');
    renderCurrent();
  };
  // days
  $('#dPrev').onclick = () => stepDay(-1);
  $('#dNext').onclick = () => stepDay(1);
  $('#dTitle').onclick = openCalendar;
  $('#dSelect').onclick = () => { D.selecting = !D.selecting; D.sel.clear(); renderDays(); };
  $('#dSelAll').onclick = () => { for (const i of vis()) if (i.day === S.day) D.sel.add(i.id); renderDays(); };
  $('#dSelMemo').onclick = async () => {
    const sel = [...D.sel].map((id) => S.byId.get(id)).filter(Boolean);
    if (!sel.length) return;
    const same = sel.every((i) => (i.memo || '') === (sel[0].memo || '')) ? sel[0].memo || '' : '';
    const t = await promptText(`메모 · ${sel.length}개`, same, { hint: '고른 사진 모두에 같은 메모를 붙여요.' });
    if (t === null) return;
    await putRecords(sel.map((i) => ({ ...i, ...memoPatch(i, t) })));
    renderDays();
  };
  $('#dSelReport').onclick = () => makeReport([...D.sel].map((id) => S.byId.get(id)));
  $('#dPC').onclick = () => sendToPC(S.day);
  $('#dSelNum').onclick = () => { const sel = [...D.sel].map((id) => S.byId.get(id)).filter(Boolean); if (sel.length) numberSelected(sel); };
  $('#dSelExport').onclick = () => exportItems([...D.sel].map((id) => S.byId.get(id)).filter(Boolean));
  $('#dSelShare').onclick = () => shareBatch([...D.sel].map((id) => S.byId.get(id)).filter(Boolean));
  bindDragSelect();
  $('#dSelDelete').onclick = async () => {
    const ids = [...D.sel];
    if (!ids.length) return;
    if (!(await confirmBox(`${ids.length}개를 지울까요?`, '지우면 되돌릴 수 없어요.', '지우기', true))) return;
    for (const id of ids) await removeItem(id);
    D.sel.clear();
    D.selecting = false;
    toast('지웠어요');
    renderCurrent();
  };
  $('#dAlbum').onclick = () => importMedia(S.day, false);
  // plan
  $('#pSheetClose').onclick = () => { $('#pSheet').hidden = true; S.planSel = null; PV.refresh(); };
  $('#pfWhen').onchange = (e) => { PF.when = e.target.value; if (PF.when === 'day' && !PF.day) PF.day = today(); planFilterChanged(); };
  $('#pfDay').onchange = (e) => { PF.day = e.target.value || today(); planFilterChanged(); };
  $('#pfKind').onchange = (e) => { PF.kind = e.target.value; planFilterChanged(); };
  $('#pfFind').oninput = (e) => { PF.q = e.target.value; planFilterChanged(); };
  $('#pfFind').onkeydown = (e) => { if (e.key === 'Enter') e.target.blur(); };
  $('#pfClear').onclick = () => { Object.assign(PF, { when: 'all', day: '', kind: 'all', q: '' }); planFilterChanged(); };
  $('#pRoomEdit').onclick = () => { if (S.planFloor) { $('#pSheet').hidden = true; RE.open(S.planFloor); } };
  $('#pRooms').onchange = (e) => { S.settings.showRooms = e.target.checked; saveSettings(); if (planCtx && planCtx.name === 'tab') PV.showRooms(e.target.checked); };
  // issues
  $$('#iFilter button').forEach((b) => { b.onclick = () => { S.issueFilter = b.dataset.f; renderIssues(); }; });
  // camera follows the app being shown or hidden
  // leaving the app for a moment keeps the camera; iOS pauses it and it resumes on return
  let hiddenAt = 0;
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      hiddenAt = Date.now();
      saveResume();
      // not while a video is being made, and not just after starting (iOS hides the app around its camera prompt)
      if (!cam.recording && cam.startedAt && Date.now() - cam.startedAt > 3000) cam.stop();
      return;
    }
    // back after a while (or on another day): TBM mode is over. iPhone can report "shown" without having reported
    // "hidden" (around its permission windows, e.g. the camera prompt right after + 찍기): that is not a return.
    if (S.mode === 'tbm' && hiddenAt && (Date.now() - hiddenAt > 10 * 60e3 || dayOf(hiddenAt) !== today())) { S.mode = 'normal'; renderCamBanner(); }
    hiddenAt = 0;
    if (S.tab === 'camera' && $('#sheet').hidden && S.pkg) startCamera();
  });
  window.addEventListener('pagehide', saveResume);
  sensors.onturn = renderCamTurn;
  window.addEventListener('resize', placeToast);
  bindViewerGestures();
  bindSheets();
}

function showWelcome() {
  setStatusColor('welcome');
  let w = $('#welcome');
  if (!w) { w = el('div', { id: 'welcome', class: 'overlay welcome-ov' }); document.body.append(w); }
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standalone = navigator.standalone === true || (window.matchMedia && matchMedia('(display-mode: standalone)').matches);
  w.replaceChildren(el('div', { class: 'welcome' },
    el('h2', {}, '현장 사진'),
    el('p', {}, '찍은 사진에 도면 위치·부재·방향을 붙여 정리해요. 사진과 기록은 이 폰 안에만 저장되고, 어디로도 보내지 않아요.'),
    ios && !standalone ? el('div', { class: 'banner' }, el('span', {},
      '먼저 Safari 아래쪽 공유 버튼 → "홈 화면에 추가"를 누른 뒤, 홈 화면의 "현장사진" 아이콘으로 다시 열어 주세요. Safari에서 넣은 도면·사진은 홈 화면 앱으로 옮겨지지 않아요.')) : null,
    el('p', {}, '시작하려면 받은 도면 파일(.json)을 가져오세요. "파일" 앱에 저장해 두면 고를 수 있어요.'),
    el('button', {
      class: 'btn primary big',
      onclick: async () => { const [f] = await pickFiles(); if (f && (await importPackage(f))) { w.hidden = true; startApp(); } },
    }, '도면 파일 가져오기'),
    el('button', {
      class: 'btn',
      onclick: async () => { const [f] = await pickFiles({ accept: '.zip,application/zip' }); if (f && (await restoreFrom(f)) && S.pkg) { w.hidden = true; startApp(); } },
    }, '백업 파일에서 복원'),
    el('p', { class: 'cal-note' }, `버전 ${APP_VERSION}`)));
  w.hidden = false;
}

function startApp(r = null) {
  updateBadge();
  if (!r) { showTab('camera'); return; }
  if (r.day) S.day = r.day;
  if (r.planFloor && S.floors.some((f) => f.key === r.planFloor)) S.planFloor = r.planFloor;
  if (r.issueFilter) S.issueFilter = r.issueFilter;
  const tab = $(`#tabs button[data-tab="${r.tab}"]`) ? r.tab : 'camera';
  showTab(tab);
  if (r.scroll) requestAnimationFrame(() => { const sc = $(`.screen[data-tab="${tab}"] .scroll`); if (sc) sc.scrollTop = r.scroll; });
  // a photo whose location step was cut off: back to that step
  const it = r.sheetItem && S.byId.get(r.sheetItem);
  if (it && !it.pin && !it.tbm && !it.doc) openSheet({ mode: 'edit', item: it });
  else if (r.box && r.box.id) openSheetAt(r.box.id, r.box.page, r.box.view);
}

function registerSW() {
  if (!('serviceWorker' in navigator)) return null;
  const local = location.hostname === 'localhost' || location.hostname === '127.0.0.1';
  if (location.protocol !== 'https:' && !local) return null;
  const p = navigator.serviceWorker.register('sw.js').then((reg) => { S.swReg = reg; return reg; }).catch(() => null);
  let had = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (had && !S.updating) toast('새 버전을 받았어요. 앱을 다시 열면 바뀌어요.', 3500);
    had = true;
  });
  return p;
}
// While the start screen is up, look for a newer version once. If there is one, take it and restart right away,
// before the camera starts, so the first launch after an update already runs it (also in Safari before
// "홈 화면에 추가", where an old saved copy would otherwise be what gets added).
async function updateOnLaunch(regP) {
  if (!regP || !navigator.serviceWorker.controller || navigator.onLine === false) return false;
  const reg = await regP;
  if (!reg) return false;
  const timeout = (ms) => new Promise((r) => setTimeout(r, ms));
  try { await Promise.race([reg.update(), timeout(2500)]); } catch (e) { return false; }
  const next = reg.installing || reg.waiting;
  if (!next) return false;
  S.updating = true;
  const tip = document.querySelector('#splash .splash-tip');
  if (tip) tip.textContent = '새 버전 받는 중…';
  const took = await Promise.race([
    new Promise((r) => navigator.serviceWorker.addEventListener('controllerchange', () => r(true), { once: true })),
    timeout(12000).then(() => false),
  ]);
  if (took) { location.reload(); return true; }
  S.updating = false;
  if (tip) tip.textContent = '화면을 누르면 바로 시작해요';
  return false;
}

// after a quick restart: look for a new version without making anyone wait. If one arrives within a few seconds and
// nothing has been touched yet, restart into it (it opens at the same place); otherwise it is used next time.
async function updateQuietly(regP) {
  if (!regP || !navigator.serviceWorker.controller || navigator.onLine === false) return;
  const t0 = Date.now();
  let touched = false;
  const mark = () => { touched = true; };
  document.addEventListener('pointerdown', mark, { once: true, capture: true });
  const reg = await regP;
  if (!reg) return;
  S.updating = true; // the "새 버전을 받았어요" toast is handled here
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!touched && Date.now() - t0 < 8000 && !cam.recording && !C.open) { saveResume(); location.reload(); return; }
    toast('새 버전을 받았어요. 앱을 다시 열면 바뀌어요.', 3500);
  }, { once: true });
  try { await reg.update(); } catch (e) { /* offline or busy: next time */ }
  if (!reg.installing && !reg.waiting) S.updating = false;
}

async function boot() {
  try {
    await db.openDB();
  } catch (e) {
    document.body.append(el('div', { class: 'overlay welcome-ov' }, el('div', { class: 'welcome' },
      el('h2', {}, '저장소를 열 수 없어요'), el('p', {}, '개인정보 보호(비공개) 모드에서는 쓸 수 없어요. 일반 모드나 홈 화면 앱으로 열어 주세요.'))));
    hideSplash(true);
    return;
  }
  db.persist();
  splashProgress(15);
  S.settings = { ...S.settings, ...((await db.kvGet('settings', {})) || {}) };
  S.lastSetup = await db.kvGet('lastSetup', null);
  S.shared = new Set((await db.kvGet('inPhotos', [])) || []);
  S.pc = new Set((await db.kvGet('toPC', [])) || []);
  splashProgress(35);
  setItems(await db.all('items'));
  splashProgress(60);
  // a photo whose location step was interrupted is kept as a "위치 없음" photo
  const drafts = S.items.filter((i) => i.draft);
  if (drafts.length) await putRecords(drafts.map((d) => ({ ...d, draft: false })));
  bindUI();
  const regP = registerSW();
  if (!RESUME && (await updateOnLaunch(regP))) return;
  // once: drawings and photos that an earlier restore saved as the whole backup ZIP
  let repaired = null;
  if (!(await db.kvGet('zipRepair'))) {
    repaired = await repairStored(S.items).catch(() => null);
    if (repaired) await db.kvSet('zipRepair', { at: Date.now(), ...repaired });
  }
  if (!(window.DeviceOrientationEvent && typeof DeviceOrientationEvent.requestPermission === 'function')) sensors.start();
  splashProgress(75);
  const pkg = await db.kvGet('pkg');
  if (!pkg) { showWelcome(); hideSplash(); return; }
  applyPkg(pkg);
  splashProgress(90);
  startApp(RESUME);
  hideSplash();
  if (RESUME) updateQuietly(regP);
  if (repaired) repairNotice(repaired);
}

window.__app = { S, PV, db, cam }; // for checking on a computer; nothing here leaves the phone
boot().catch((e) => { hideSplash(true); alertBox('앱을 여는 중 문제가 생겼어요', (e && e.message) || String(e)); });
