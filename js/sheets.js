// 도면함: PDF drawings put on the phone from the Files app, listed by name and opened full screen.
// Files stay in IndexedDB on this phone (never sent anywhere, not in the backup file because of their size).
// The page is drawn once to fit the screen; when zoomed in, the part on screen is drawn again sharp from the PDF.
import { $, el, uid, toast, fmtBytes, ownCopy, headOf } from './util.js';
import { confirmBox, alertBox, busy, pickFiles } from './ui.js';
import { loadPdfLib } from './plan.js';
import * as db from './db.js';

const B = { list: [], find: '' };
const V = { doc: null, meta: null, page: null, num: 1, w: 0, h: 0, s: 1, tx: 0, ty: 0, fit: 1, gen: 0, base: null, hi: null, timer: 0, hiView: null };

const cmpName = (a, b) => a.name.localeCompare(b.name, 'ko', { numeric: true });
const shortName = (n) => n.replace(/\.pdf$/i, '');
const dateText = (ts) => { const d = new Date(ts); return `${d.getMonth() + 1}/${d.getDate()}`; };

async function load() { B.list = (await db.all('sheets')).sort(cmpName); }

export async function renderSheets() {
  await load();
  const q = B.find.trim().toLowerCase();
  const rows = q ? B.list.filter((m) => m.name.toLowerCase().includes(q)) : B.list;
  const total = B.list.reduce((n, m) => n + (m.size || 0), 0);
  $('#bInfo').textContent = B.list.length ? `도면 ${B.list.length}개 · ${fmtBytes(total)}${q ? ` · 찾은 것 ${rows.length}개` : ''}` : '';
  $('#bEmpty').hidden = B.list.length > 0;
  const list = $('#bList');
  list.replaceChildren(...rows.map((m) => el('div', { class: 'b-row' },
    el('button', { class: 'b-open', onclick: () => openSheet(m.id) },
      el('b', {}, shortName(m.name)),
      el('small', {}, [`${m.pages || '?'}장`, fmtBytes(m.size || 0), `${dateText(m.added)} 넣음`].join(' · '))),
    el('button', { class: 'icon-btn', 'aria-label': `${shortName(m.name)} 지우기`, onclick: () => removeSheet(m) }, '✕'))));
  if (q && !rows.length) list.append(el('p', { class: 'empty' }, '이름에 그 글자가 든 도면이 없어요.'));
}

async function pageCount(blob) {
  const lib = await loadPdfLib();
  const doc = await lib.getDocument({ data: new Uint8Array(await blob.arrayBuffer()) }).promise;
  const n = doc.numPages;
  doc.destroy();
  return n;
}

async function addSheets() {
  const files = await pickFiles({ accept: '.pdf,application/pdf', multiple: true });
  if (!files.length) return;
  const b = busy('도면 넣는 중…');
  let added = 0, replaced = 0;
  const skipped = [];
  try {
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      b.set(`도면 넣는 중… ${i + 1}/${files.length}`);
      const head = await headOf(f, 5);
      const isPdf = head.length >= 5 && String.fromCharCode(...head) === '%PDF-';
      if (!isPdf) { skipped.push(f.name); continue; }
      const blob = await ownCopy(f, 'application/pdf');
      let pages = 0;
      try { pages = await pageCount(blob); } catch (e) { skipped.push(f.name); continue; }
      const old = B.list.find((m) => m.name === f.name);
      const id = old ? old.id : uid('s');
      await db.put('sheetFiles', { id, blob });
      await db.put('sheets', { id, name: f.name, size: blob.size, pages, added: Date.now(), lastPage: 1 });
      if (old) replaced++; else added++;
      await load();
    }
  } catch (e) {
    b.done();
    const full = e && (e.name === 'QuotaExceededError' || /quota/i.test(String(e.message)));
    await alertBox('도면을 다 넣지 못했어요', full ? '폰 저장 공간이 모자라요. 안 쓰는 도면을 지우고 다시 넣어 주세요.' : String(e && e.message || e));
    renderSheets();
    return;
  }
  b.done();
  renderSheets();
  const msg = [added && `${added}개 넣음`, replaced && `같은 이름 ${replaced}개 새로 바꿈`].filter(Boolean).join(' · ');
  if (skipped.length) {
    const dwg = skipped.some((n) => /\.dwg$/i.test(n));
    await alertBox(msg || '넣은 도면이 없어요', `PDF가 아니라서 빼놓은 파일: ${skipped.join(', ')}${dwg ? '\n\nDWG는 아직 못 열어요. PDF로 바꾼 파일을 넣어 주세요.' : ''}`);
  } else if (msg) toast(msg);
}

async function removeSheet(m) {
  if (!(await confirmBox('도면 지우기', `${shortName(m.name)}\n이 폰에서 지울까요? 컴퓨터에 있는 원본은 그대로예요.`, '지우기', true))) return;
  await db.del('sheetFiles', m.id);
  await db.del('sheets', m.id);
  toast('지웠어요');
  renderSheets();
}

// ------------------------------------------------------------ viewer
const stage = () => $('#svStage');
const DPR = () => Math.min(3, window.devicePixelRatio || 1);

async function openSheet(id) {
  const m = await db.get('sheets', id);
  const f = await db.get('sheetFiles', id);
  if (!m || !f || !f.blob) { toast('도면 파일을 찾지 못했어요'); renderSheets(); return; }
  closeViewer();
  const gen = ++V.gen;
  V.meta = m;
  $('#sheetView').hidden = false;
  $('#svTitle').textContent = shortName(m.name);
  $('#svPage').textContent = '';
  setMsg('도면 여는 중…');
  try {
    const lib = await loadPdfLib();
    const doc = await lib.getDocument({ data: new Uint8Array(await f.blob.arrayBuffer()) }).promise;
    if (gen !== V.gen) { doc.destroy(); return; }
    V.doc = doc;
    await showPage(Math.min(Math.max(1, m.lastPage || 1), doc.numPages));
    db.put('sheets', { ...m, opened: Date.now() }).catch(() => {});
  } catch (e) {
    if (gen === V.gen) setMsg('이 도면을 열지 못했어요.\n파일이 PDF가 맞는지 확인해 주세요.');
  }
}

function setMsg(t) { const m = $('#svMsg'); m.textContent = t || ''; m.hidden = !t; }

function closeViewer() {
  V.gen++;
  clearTimeout(V.timer);
  if (V.hi) { try { V.hi.cancel(); } catch (e) { /* ignore */ } V.hi = null; }
  if (V.base) { try { V.base.cancel(); } catch (e) { /* ignore */ } V.base = null; }
  if (V.doc) { V.doc.destroy(); V.doc = null; }
  V.page = null;
  for (const c of [$('#svBase'), $('#svHi')]) { c.width = 0; c.height = 0; } // let iOS have the memory back
  $('#svHi').hidden = true;
  $('#sheetView').hidden = true;
}

async function showPage(n) {
  const gen = V.gen;
  V.num = n;
  $('#svPage').textContent = `${n} / ${V.doc.numPages}`;
  $('#svPrev').disabled = n <= 1;
  $('#svNext').disabled = n >= V.doc.numPages;
  const page = await V.doc.getPage(n);
  if (gen !== V.gen) return;
  V.page = page;
  const vp = page.getViewport({ scale: 1 });
  V.w = vp.width; V.h = vp.height;
  $('#svHi').hidden = true;
  fit();
  await drawBase();
  if (gen !== V.gen) return;
  setMsg('');
  if (V.meta && V.meta.lastPage !== n) { V.meta = { ...V.meta, lastPage: n }; db.put('sheets', V.meta).catch(() => {}); }
}

// the whole page, sharp enough for the fitted view; kept small for the phone's memory
async function drawBase() {
  const gen = V.gen;
  const c = $('#svBase');
  const k = Math.min(V.fit * DPR() * 1.5, 4096 / Math.max(V.w, V.h), Math.sqrt(12e6 / (V.w * V.h)));
  c.width = Math.round(V.w * k); c.height = Math.round(V.h * k);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
  if (V.base) { try { V.base.cancel(); } catch (e) { /* ignore */ } }
  V.base = V.page.render({ canvasContext: ctx, viewport: V.page.getViewport({ scale: k }) });
  try { await V.base.promise; } catch (e) { /* cancelled */ }
  if (gen === V.gen) V.base = null;
  V.baseK = k;
}

function fit() {
  const r = stage().getBoundingClientRect();
  V.fit = Math.min(r.width / V.w, r.height / V.h) * 0.98;
  V.s = V.fit;
  V.tx = (r.width - V.w * V.s) / 2;
  V.ty = (r.height - V.h * V.s) / 2;
  apply();
}

function clampView() {
  const r = stage().getBoundingClientRect();
  V.s = Math.max(V.fit * 0.8, Math.min(V.fit * 60, V.s));
  const pw = V.w * V.s, ph = V.h * V.s;
  // keep some of the page on screen
  const mx = Math.min(pw, r.width) * 0.5, my = Math.min(ph, r.height) * 0.5;
  V.tx = Math.min(r.width - mx, Math.max(mx - pw, V.tx));
  V.ty = Math.min(r.height - my, Math.max(my - ph, V.ty));
}

function apply() {
  if (!V.page) return;
  clampView();
  const w = $('#svWorld');
  w.style.width = V.w + 'px'; w.style.height = V.h + 'px';
  w.style.transform = `translate(${V.tx}px, ${V.ty}px) scale(${V.s})`;
  const hi = $('#svHi');
  if (V.hiView && !hi.hidden) {
    const k = V.s / V.hiView.s;
    hi.style.transform = `translate(${V.tx - V.hiView.tx * k}px, ${V.ty - V.hiView.ty * k}px) scale(${k})`;
  }
  clearTimeout(V.timer);
  V.timer = setTimeout(drawHi, 180);
}

// the part on screen, drawn again from the PDF at the zoom it is seen at
async function drawHi() {
  if (!V.page || !V.baseK) return;
  const d = DPR();
  if (V.s * d <= V.baseK * 1.05) { $('#svHi').hidden = true; return; }
  const gen = V.gen;
  const r = stage().getBoundingClientRect();
  const view = { s: V.s, tx: V.tx, ty: V.ty };
  const off = el('canvas');
  off.width = Math.round(r.width * d); off.height = Math.round(r.height * d);
  const ctx = off.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, off.width, off.height);
  if (V.hi) { try { V.hi.cancel(); } catch (e) { /* ignore */ } }
  const task = V.page.render({ canvasContext: ctx, viewport: V.page.getViewport({ scale: view.s * d }), transform: [1, 0, 0, 1, view.tx * d, view.ty * d] });
  V.hi = task;
  try { await task.promise; } catch (e) { return; }
  if (gen !== V.gen || V.hi !== task) return;
  V.hi = null;
  const hi = $('#svHi');
  hi.width = off.width; hi.height = off.height;
  hi.style.width = r.width + 'px'; hi.style.height = r.height + 'px';
  hi.getContext('2d').drawImage(off, 0, 0);
  off.width = 0; off.height = 0;
  V.hiView = view;
  hi.hidden = false;
  const k = V.s / view.s;
  hi.style.transform = `translate(${V.tx - view.tx * k}px, ${V.ty - view.ty * k}px) scale(${k})`;
}

function zoomAt(f, x, y) {
  const s = Math.max(V.fit * 0.8, Math.min(V.fit * 60, V.s * f));
  const k = s / V.s;
  V.tx = x - (x - V.tx) * k; V.ty = y - (y - V.ty) * k; V.s = s;
  apply();
}

function bindGestures() {
  const st = stage();
  const pts = new Map();
  let last = null, lastTap = 0, moved = 0;
  const local = (e) => { const r = st.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  const pair = () => { const [a, b] = [...pts.values()]; return { c: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], d: Math.hypot(a[0] - b[0], a[1] - b[1]) }; };
  st.addEventListener('pointerdown', (e) => {
    if (!V.page) return;
    st.setPointerCapture(e.pointerId);
    pts.set(e.pointerId, local(e));
    last = pts.size === 2 ? pair() : null;
    if (pts.size === 1) moved = 0;
  });
  st.addEventListener('pointermove', (e) => {
    if (!pts.has(e.pointerId)) return;
    const p0 = pts.get(e.pointerId), p = local(e);
    pts.set(e.pointerId, p);
    if (pts.size === 1) {
      moved += Math.abs(p[0] - p0[0]) + Math.abs(p[1] - p0[1]);
      V.tx += p[0] - p0[0]; V.ty += p[1] - p0[1]; apply();
    } else if (pts.size === 2 && last) {
      const now = pair();
      moved += 99;
      V.tx += now.c[0] - last.c[0]; V.ty += now.c[1] - last.c[1];
      if (last.d > 10) zoomAt(now.d / last.d, now.c[0], now.c[1]); else apply();
      last = now;
    }
  });
  const up = (e) => {
    if (!pts.has(e.pointerId)) return;
    const p = pts.get(e.pointerId);
    pts.delete(e.pointerId);
    last = pts.size === 2 ? pair() : null;
    if (pts.size === 0 && moved < 10 && e.type === 'pointerup') {
      const t = Date.now();
      if (t - lastTap < 320) { lastTap = 0; if (V.s > V.fit * 1.5) fit(); else zoomAt(3, p[0], p[1]); } else lastTap = t;
    }
  };
  st.addEventListener('pointerup', up);
  st.addEventListener('pointercancel', up);
  st.addEventListener('wheel', (e) => { e.preventDefault(); const p = local(e); zoomAt(Math.exp(-e.deltaY / 300), p[0], p[1]); }, { passive: false });
  // iOS Safari's own pinch would zoom the whole app
  for (const t of ['gesturestart', 'gesturechange']) st.addEventListener(t, (e) => e.preventDefault());
  new ResizeObserver(() => { if (V.page && !$('#sheetView').hidden) { const atFit = V.s <= V.fit * 1.02; if (atFit) fit(); else apply(); } }).observe(st);
}

export function bindSheets() {
  $('#bAdd').onclick = addSheets;
  $('#bFind').oninput = (e) => { B.find = e.target.value; renderSheets(); };
  $('#svClose').onclick = closeViewer;
  $('#svPrev').onclick = () => { if (V.doc && V.num > 1) showPage(V.num - 1); };
  $('#svNext').onclick = () => { if (V.doc && V.num < V.doc.numPages) showPage(V.num + 1); };
  $('#svFit').onclick = () => { if (V.page) fit(); };
  bindGestures();
}
