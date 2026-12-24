// 도면함: PDF and DWG drawings put on the phone from the Files app, listed by name and opened full screen.
// Files stay in IndexedDB on this phone (never sent anywhere, not in the backup file because of their size).
// The page is drawn once to fit the screen; when zoomed in, the part on screen is drawn again sharp.
// A DWG is read on the phone the first time it is opened (js/dwg-worker.js) and what came out is kept with the file.
import { $, el, uid, toast, fmtBytes, ownCopy, headOf, readZip, isZipHead } from './util.js';
import { confirmBox, alertBox, busy, pickFiles, choose, promptText } from './ui.js';
import { loadPdfLib } from './plan.js';
import { readDwg, dwgSource, isDwgHead } from './dwg.js';
import * as db from './db.js';

// path: the folder being looked at, as on a computer ([] = the top); sel: drawings ticked in 선택 mode
const PATH_KEY = 'fp-box-path';
const B = { list: [], find: '', path: readPath(), sel: null };
function readPath() { try { const v = JSON.parse(localStorage.getItem(PATH_KEY) || '[]'); return Array.isArray(v) ? v.map(String) : []; } catch (e) { return []; } }
function savePath() { try { localStorage.setItem(PATH_KEY, JSON.stringify(B.path)); } catch (e) { /* only a convenience */ } }
const SEP = ' / ';
const partsOf = (folder) => (folder ? String(folder).split(SEP).map((x) => x.trim()).filter(Boolean) : []);
const joinPath = (parts) => parts.join(SEP);
const V = { src: null, meta: null, page: null, num: 1, w: 0, h: 0, s: 1, tx: 0, ty: 0, fit: 1, gen: 0, base: null, hi: null, timer: 0, hiView: null };

const cmpName = (a, b) => (a.folder || '').localeCompare(b.folder || '', 'ko', { numeric: true }) || a.name.localeCompare(b.name, 'ko', { numeric: true });
const shortName = (n) => n.replace(/\.(pdf|dwg)$/i, '');
const kindOf = (m) => m.kind || 'pdf';
const dateText = (ts) => { const d = new Date(ts); return `${d.getMonth() + 1}/${d.getDate()}`; };

async function load() { B.list = (await db.all('sheets')).sort(cmpName); }

function infoOf(m) {
  return [kindOf(m).toUpperCase(), m.pages ? `${m.pages}장` : m.crashed ? '열다가 앱이 꺼짐 · PDF로 넣어 주세요' : kindOf(m) === 'dwg' && m.size > DWG_SAFE_MB * 1e6 ? '커서 폰에서 열기 어려움' : '장 수는 처음 열 때', fmtBytes(m.size || 0), `${dateText(m.added)} 넣음`];
}

function sheetRow(m, showFolder) {
  const info = infoOf(m);
  if (showFolder && m.folder) info.unshift(partsOf(m.folder).join(' › '));
  if (B.sel) {
    const on = B.sel.has(m.id);
    return el('div', { class: 'b-row b-pick' + (on ? ' on' : '') },
      el('button', { class: 'b-open', 'aria-pressed': String(on), onclick: () => { if (on) B.sel.delete(m.id); else B.sel.add(m.id); renderSheets(); } },
        el('b', {}, `${on ? '☑' : '☐'} ${shortName(m.name)}`), el('small', {}, info.join(' · '))));
  }
  return el('div', { class: 'b-row' },
    el('button', { class: 'b-open', onclick: () => openSheet(m.id) }, el('b', {}, shortName(m.name)), el('small', {}, info.join(' · '))),
    el('button', { class: 'icon-btn', 'aria-label': `${shortName(m.name)} 옮기기·지우기`, onclick: () => sheetMenu(m) }, '⋯'));
}

// a folder inside the one being looked at: tap to go in, ⋯ to rename or delete everything in it
function folderRow(name, items) {
  const size = items.reduce((n, m) => n + (m.size || 0), 0);
  const path = [...B.path, name];
  return el('div', { class: 'b-row b-folder' },
    el('button', { class: 'b-open', onclick: () => goTo(path) },
      el('b', {}, `📁 ${name}`), el('small', {}, `도면 ${items.length}개 · ${fmtBytes(size)}`)),
    B.sel ? el('span') : el('button', { class: 'icon-btn', 'aria-label': `${name} 폴더 이름 바꾸기·지우기`, onclick: () => folderMenu(path, items) }, '⋯'));
}

function goTo(path) { B.path = path; savePath(); renderSheets(); const sc = $('#scr-box .scroll'); if (sc) sc.scrollTop = 0; }

// 도면함 › 3. 작업도면 › 연결통로 흙막이도면: each step goes back there
function crumbs() {
  const bar = el('nav', { class: 'b-crumbs', 'aria-label': '지금 보는 폴더' });
  if (B.path.length) bar.append(el('button', { class: 'btn b-up', 'aria-label': '위 폴더로', onclick: () => goTo(B.path.slice(0, -1)) }, '‹'));
  bar.append(el('button', { class: 'b-crumb' + (B.path.length ? '' : ' cur'), onclick: () => goTo([]) }, '도면함'));
  B.path.forEach((p, i) => {
    bar.append(el('span', { class: 'b-sep' }, '›'));
    bar.append(el('button', { class: 'b-crumb' + (i === B.path.length - 1 ? ' cur' : ''), onclick: () => goTo(B.path.slice(0, i + 1)) }, p));
  });
  return bar;
}

function selBar() {
  const n = B.sel.size;
  return el('div', { class: 'b-selbar' },
    el('span', {}, n ? `${n}개 고름` : '옮기거나 지울 도면을 누르세요'),
    el('button', { class: 'btn', disabled: !n, onclick: () => moveSheets([...B.sel]) }, '옮기기'),
    el('button', { class: 'btn danger', disabled: !n, onclick: () => removeSheets([...B.sel]) }, '지우기'),
    el('button', { class: 'btn', onclick: () => { B.sel = null; renderSheets(); } }, '끝'));
}

export async function renderSheets() {
  await load();
  const q = B.find.trim().toLowerCase();
  const total = B.list.reduce((n, m) => n + (m.size || 0), 0);
  $('#bEmpty').hidden = B.list.length > 0;
  const list = $('#bList');
  const tools = el('div', { class: 'b-tools' });
  if (B.sel) tools.append(selBar());
  if (q) {
    const rows = B.list.filter((m) => m.name.toLowerCase().includes(q) || (m.folder || '').toLowerCase().includes(q));
    $('#bInfo').textContent = `도면 ${B.list.length}개 중 찾은 것 ${rows.length}개`;
    list.replaceChildren(tools, ...rows.map((m) => sheetRow(m, true)));
    if (!rows.length) list.append(el('p', { class: 'empty' }, '이름에 그 글자가 든 도면이 없어요.'));
    return;
  }
  // the folder looked at may be gone (emptied, renamed): go up to one that is still there
  while (B.path.length && !B.list.some((m) => joinPath(partsOf(m.folder).slice(0, B.path.length)) === joinPath(B.path))) B.path = B.path.slice(0, -1);
  savePath();
  const here = [], sub = new Map();
  for (const m of B.list) {
    const ps = partsOf(m.folder);
    if (joinPath(ps.slice(0, B.path.length)) !== joinPath(B.path)) continue;
    if (ps.length === B.path.length) { here.push(m); continue; }
    const name = ps[B.path.length];
    if (!sub.has(name)) sub.set(name, []);
    sub.get(name).push(m);
  }
  const names = [...sub.keys()].sort((a, b) => a.localeCompare(b, 'ko', { numeric: true }));
  const inHere = here.length + names.reduce((n, k) => n + sub.get(k).length, 0);
  $('#bInfo').textContent = B.list.length ? (B.path.length ? `이 폴더 도면 ${inHere}개 · 전체 ${B.list.length}개 · ${fmtBytes(total)}` : `도면 ${B.list.length}개 · ${fmtBytes(total)}`) : '';
  // where we are, and 선택 on the same line
  const head = el('div', { class: 'b-head' }, crumbs(), B.sel ? null : el('button', { class: 'btn b-selbtn', onclick: () => { B.sel = new Set(); renderSheets(); } }, '선택'));
  list.replaceChildren(...(B.list.length ? [head, tools] : []), ...names.map((k) => folderRow(k, sub.get(k))), ...here.map((m) => sheetRow(m, false)));
}

// every folder there is (and the ones above them), for "옮길 곳"
function allFolders() {
  const set = new Set();
  for (const m of B.list) { const ps = partsOf(m.folder); for (let i = 1; i <= ps.length; i++) set.add(joinPath(ps.slice(0, i))); }
  return [...set].sort((a, b) => a.localeCompare(b, 'ko', { numeric: true }));
}

async function askFolder(title, from) {
  const cur = joinPath(B.path);
  const opts = [{ label: '새 폴더 만들기…', value: '\u0000new', desc: cur ? `지금 보는 폴더(${partsOf(cur).join(' › ')}) 안에` : '도면함 맨 위에' },
    { label: '도면함 맨 위', value: '', current: from === '' }];
  for (const f of allFolders()) opts.push({ label: partsOf(f).join(' › '), value: f, current: f === from });
  const v = await choose(title, opts);
  if (v === undefined || v === null) return null;
  if (v !== '\u0000new') return v;
  const name = await promptText('새 폴더 이름', '', { placeholder: '예: 5. 샵도면', ok: '만들기', multiline: false });
  if (!name || !name.replace(/[\/›]/g, '').trim()) return null;
  return joinPath([...B.path, name.replace(/[\/›]/g, ' ').trim()]);
}

async function moveSheets(ids) {
  const first = B.list.find((m) => m.id === ids[0]);
  const to = await askFolder(ids.length > 1 ? `${ids.length}개 옮길 곳` : '옮길 곳', first ? first.folder || '' : '');
  if (to === null) return;
  for (const id of ids) { const m = await db.get('sheets', id); if (m) await db.put('sheets', { ...m, folder: to || undefined }); }
  toast(`${ids.length}개 옮겼어요 → ${to ? partsOf(to).join(' › ') : '도면함 맨 위'}`, 2200);
  B.sel = null;
  goTo(partsOf(to));
}

async function removeSheets(ids) {
  if (!(await confirmBox('도면 지우기', `고른 도면 ${ids.length}개를 이 폰에서 지울까요? 컴퓨터에 있는 원본은 그대로예요.`, '지우기', true))) return;
  for (const id of ids) { await db.del('sheetFiles', id); await db.del('sheets', id); }
  toast(`${ids.length}개 지웠어요`);
  B.sel = null;
  renderSheets();
}

async function sheetMenu(m) {
  const v = await choose(shortName(m.name), [{ label: '다른 폴더로 옮기기', value: 'move' }, { label: '지우기', value: 'del' }]);
  if (v === 'move') moveSheets([m.id]);
  else if (v === 'del') removeSheet(m);
}

async function folderMenu(path, items) {
  const v = await choose(path[path.length - 1], [{ label: '폴더 이름 바꾸기', value: 'ren' }, { label: '폴더째 다른 곳으로 옮기기', value: 'move' }, { label: `폴더 지우기 (도면 ${items.length}개)`, value: 'del' }]);
  if (v === 'ren') {
    const name = await promptText('폴더 이름', path[path.length - 1], { ok: '바꾸기', multiline: false });
    if (!name || !name.replace(/[\/›]/g, '').trim()) return;
    await refolder(items, path, [...path.slice(0, -1), name.replace(/[\/›]/g, ' ').trim()]);
  } else if (v === 'move') {
    const to = await askFolder('폴더를 옮길 곳', joinPath(path.slice(0, -1)));
    if (to === null) return;
    if ((to + SEP).startsWith(joinPath(path) + SEP)) { toast('자기 안으로는 옮길 수 없어요'); return; }
    await refolder(items, path, [...partsOf(to), path[path.length - 1]]);
  } else if (v === 'del') removeFolder(path, items);
}

// everything under `from` goes under `to`, keeping its folders below that
async function refolder(items, from, to) {
  for (const it of items) {
    const m = await db.get('sheets', it.id);
    if (!m) continue;
    const ps = partsOf(m.folder);
    await db.put('sheets', { ...m, folder: joinPath([...to, ...ps.slice(from.length)]) });
  }
  toast('옮겼어요');
  renderSheets();
}

async function removeFolder(path, items) {
  const name = path.join(' › ');
  if (!(await confirmBox('폴더 지우기', `${name}\n안의 도면 ${items.length}개를 이 폰에서 지울까요? 컴퓨터에 있는 원본은 그대로예요.`, '모두 지우기', true))) return;
  for (const m of items) { await db.del('sheetFiles', m.id); await db.del('sheets', m.id); }
  toast(`${items.length}개 지웠어요`);
  renderSheets();
}

async function pageCount(blob) {
  const lib = await loadPdfLib();
  const doc = await lib.getDocument({ data: new Uint8Array(await blob.arrayBuffer()) }).promise;
  const n = doc.numPages;
  doc.destroy();
  return n;
}

const DWG_LIB = ['vendor/libredwg-web-0.9.10/dist/libredwg-web.js', 'vendor/libredwg-web-0.9.10/wasm/libredwg-web.js', 'vendor/libredwg-web-0.9.10/wasm/libredwg-web.wasm'];
// the DWG reader is big (8MB): it is fetched once, kept for use without internet, when the first DWG goes in
function fetchDwgLib() { if (navigator.onLine !== false) for (const u of DWG_LIB) fetch(u).catch(() => {}); }

// what one file is: a PDF, a DWG, or a ZIP holding them (in folders)
async function kindOfFile(blob) {
  const head = await headOf(blob, 6);
  if (head.length >= 5 && String.fromCharCode(...head.slice(0, 5)) === '%PDF-') return 'pdf';
  if (isDwgHead(head)) return 'dwg';
  if (isZipHead(head)) return 'zip';
  return null;
}

async function addSheets() {
  const files = await pickFiles({ multiple: true }); // no type filter: the iPhone would grey out .dwg
  if (!files.length) return;
  const b = busy('도면 넣는 중…');
  let added = 0, replaced = 0, dwg = 0;
  const skipped = [];
  // one drawing in: a PDF or DWG, from a picked file or from inside a ZIP (folder = its folder in the ZIP)
  const putOne = async (src, name, folder) => {
    const kind = await kindOfFile(src);
    if (kind !== 'pdf' && kind !== 'dwg') { skipped.push(name); return; }
    const blob = await ownCopy(src, kind === 'pdf' ? 'application/pdf' : 'application/acad');
    let pages = 0;
    if (kind === 'pdf') { try { pages = await pageCount(blob); } catch (e) { skipped.push(name); return; } }
    // the same drawing put in before without a folder moves into the folder (no second copy)
    const old = B.list.find((m) => m.name === name && (m.folder || '') === (folder || '')) ||
      (folder ? B.list.find((m) => m.name === name && !m.folder) : null);
    const id = old ? old.id : uid('s');
    await db.put('sheetFiles', { id, blob });
    await db.put('sheets', { id, name, folder: folder || undefined, kind, size: blob.size, pages, added: Date.now(), lastPage: 1 });
    if (old) { replaced++; old.folder = folder; } else { added++; B.list.push({ id, name, folder }); }
    if (kind === 'dwg') dwg++;
  };
  try {
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      b.set(`도면 넣는 중… ${i + 1}/${files.length}`);
      if ((await kindOfFile(f)) !== 'zip') { await putOne(f, f.name, ''); continue; }
      let z;
      try { z = await readZip(f, { inflate: true }); } catch (e) { skipped.push(`${f.name} (${e.message})`); continue; }
      const names = [...z.keys()].filter((n) => /\.(pdf|dwg)$/i.test(n) && !/(^|\/)__MACOSX\//.test(n));
      let k = 0;
      for (const n of names) {
        b.set(`${f.name} 넣는 중… ${++k}/${names.length}`);
        const parts = n.split('/');
        const v = z.get(n);
        let src;
        try { src = typeof v === 'function' ? await v() : v; } catch (e) { skipped.push(n); continue; }
        await putOne(src, parts.pop(), parts.join(' / '));
      }
      if (!names.length) skipped.push(`${f.name} (안에 PDF·DWG가 없어요)`);
    }
  } catch (e) {
    b.done();
    const full = e && (e.name === 'QuotaExceededError' || /quota/i.test(String(e.message)));
    await alertBox('도면을 다 넣지 못했어요', (added || replaced ? `${added + replaced}개는 넣었어요.\n` : '') + (full ? '폰 저장 공간이 모자라요. 안 쓰는 도면을 지우고 다시 넣어 주세요.' : String(e && e.message || e)));
    renderSheets();
    return;
  }
  b.done();
  if (dwg) fetchDwgLib();
  renderSheets();
  const msg = [added && `${added}개 넣음`, replaced && `같은 이름 ${replaced}개 새로 바꿈`].filter(Boolean).join(' · ');
  if (skipped.length) await alertBox(msg || '넣은 도면이 없어요', `PDF나 DWG가 아니라서 빼놓은 파일: ${skipped.slice(0, 12).join(', ')}${skipped.length > 12 ? ` 외 ${skipped.length - 12}개` : ''}`);
  else if (msg) toast(dwg ? `${msg} · DWG는 처음 열 때 정리하느라 시간이 좀 걸려요` : msg, dwg ? 3200 : 1800);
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

// a PDF behind the same small interface as a DWG: pages, open(n) -> size, render(ctx, scale, tx, ty)
function pdfSource(doc) {
  let page = null;
  return {
    kind: 'pdf',
    pages: doc.numPages,
    async open(n) { page = await doc.getPage(n); const vp = page.getViewport({ scale: 1 }); return { w: vp.width, h: vp.height }; },
    render(ctx, k, tx = 0, ty = 0) {
      const task = page.render({ canvasContext: ctx, viewport: page.getViewport({ scale: k }), transform: [1, 0, 0, 1, tx, ty] });
      return { promise: task.promise, cancel: () => task.cancel() };
    },
    destroy() { doc.destroy(); },
  };
}

// A DWG is read whole into the phone's memory (about 150MB for each MB of file). Past a few MB iOS closes the app
// ("문제가 반복적으로 발생했습니다"), so a big one is not opened without asking, and a DWG that was being read when
// the app went down is remembered and not tried again by itself.
const DWG_SAFE_MB = 6;
const OPENING_KEY = 'fp-dwg-opening';
async function checkDwgCrash() {
  let id = null;
  try { id = localStorage.getItem(OPENING_KEY); localStorage.removeItem(OPENING_KEY); } catch (e) { return; }
  if (!id) return;
  const m = await db.get('sheets', id);
  if (!m) return;
  await db.put('sheets', { ...m, crashed: true });
  await alertBox('DWG를 열다가 앱이 꺼졌어요', `${shortName(m.name)}\n이 DWG는 폰 메모리에 비해 너무 커요. 이 도면은 PDF로 바꾼 파일을 넣어 주세요.`);
}

async function openSheet(id, atPage = 0, atView = null) {
  const m = await db.get('sheets', id);
  if (!m) { toast('도면 파일을 찾지 못했어요'); renderSheets(); return; }
  if (kindOf(m) === 'dwg' && !m.pages && (m.crashed || m.size > DWG_SAFE_MB * 1e6)) {
    const why = m.crashed ? '지난번에 이 DWG를 열다가 앱이 꺼졌어요.' : `이 DWG는 ${fmtBytes(m.size)}로 커서, 열면 폰 메모리가 모자라 앱이 꺼질 수 있어요.`;
    if (!(await confirmBox('큰 DWG', `${why}\nPDF로 바꾼 파일을 쓰는 게 좋아요.`, '그래도 열기', true))) return;
  }
  const f = await db.get('sheetFiles', id);
  if (!f || !f.blob) { toast('도면 파일을 찾지 못했어요'); renderSheets(); return; }
  closeViewer();
  const gen = ++V.gen;
  V.meta = m;
  $('#sheetView').hidden = false;
  $('#svTitle').textContent = shortName(m.name);
  $('#svPage').textContent = '';
  setMsg('도면 여는 중…');
  try {
    let src;
    if (kindOf(m) === 'dwg') {
      let data = f.cache && f.cache.v === 5 ? f.cache : null; // v5: sheet borders placed as blocks or outside drawings count as frames
      if (!data) {
        const first = '\n처음 한 번만 시간이 걸려요. 다음부터는 바로 열려요.';
        setMsg('DWG 여는 중…' + first);
        try { localStorage.setItem(OPENING_KEY, id); } catch (e) { /* ignore */ }
        try {
          data = await readDwg(f.blob, (t) => { if (gen === V.gen) setMsg(`${t}…${first}`); });
        } finally {
          try { localStorage.removeItem(OPENING_KEY); } catch (e) { /* ignore */ }
        }
        if (gen !== V.gen) return;
        try { await db.put('sheetFiles', { id: f.id, blob: f.blob, cache: data }); } catch (e) { /* no room to keep it: read again next time */ }
        V.meta = { ...V.meta, pages: data.sheets.length, crashed: false };
        db.put('sheets', V.meta).catch(() => {});
      }
      src = dwgSource(data);
    } else {
      const lib = await loadPdfLib();
      const doc = await lib.getDocument({ data: new Uint8Array(await f.blob.arrayBuffer()) }).promise;
      if (gen !== V.gen) { doc.destroy(); return; }
      src = pdfSource(doc);
    }
    V.src = src;
    V.restore = atView;
    await showPage(Math.min(Math.max(1, atPage || m.lastPage || 1), src.pages));
    db.put('sheets', { ...V.meta, opened: Date.now() }).catch(() => {});
  } catch (e) {
    if (gen !== V.gen) return;
    setMsg(kindOf(m) === 'dwg' ? `이 DWG를 열지 못했어요.\n${(e && e.message) || ''}\n처음 열 때는 인터넷이 필요해요(읽는 프로그램 8MB).` : '이 도면을 열지 못했어요.\n파일이 PDF가 맞는지 확인해 주세요.');
  }
}

function setMsg(t) { const m = $('#svMsg'); m.textContent = t || ''; m.hidden = !t; }

function closeViewer() {
  V.gen++;
  clearTimeout(V.timer);
  if (V.hi) { try { V.hi.cancel(); } catch (e) { /* ignore */ } V.hi = null; }
  if (V.base) { try { V.base.cancel(); } catch (e) { /* ignore */ } V.base = null; }
  if (V.src) { V.src.destroy(); V.src = null; }
  V.page = null;
  for (const c of [$('#svBase'), $('#svHi')]) { c.width = 0; c.height = 0; } // let iOS have the memory back
  $('#svHi').hidden = true;
  $('#sheetView').hidden = true;
}

async function showPage(n) {
  const gen = V.gen;
  V.num = n;
  const lab = V.src.label ? V.src.label(n) : '';
  $('#svPage').textContent = `${n} / ${V.src.pages}${lab ? ' ' + lab : ''}`;
  $('#svPrev').disabled = n <= 1;
  $('#svNext').disabled = n >= V.src.pages;
  const size = await V.src.open(n);
  if (gen !== V.gen) return;
  V.page = size;
  V.w = size.w; V.h = size.h;
  $('#svHi').hidden = true;
  fit();
  await drawBase();
  // reopened after iOS closed the app: the same spot and zoom
  if (V.restore && gen === V.gen) {
    const r = stage().getBoundingClientRect(), v = V.restore;
    V.restore = null;
    if (v.w && Math.abs(v.w - r.width) < 2 && Math.abs(v.h - r.height) < 2) { V.s = v.s; V.tx = v.tx; V.ty = v.ty; apply(); }
  }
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
  V.base = V.src.render(ctx, k);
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
  const task = V.src.render(ctx, view.s * d, view.tx * d, view.ty * d);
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

// what the viewer shows, kept by main.js so a restart can come back to it
export function sheetsState() {
  if (!V.meta || !V.src || $('#sheetView').hidden) return null;
  const r = stage().getBoundingClientRect();
  return { id: V.meta.id, page: V.num, view: { s: V.s, tx: V.tx, ty: V.ty, w: r.width, h: r.height } };
}
export function openSheetAt(id, page, view) { return openSheet(id, page, view); }

export function bindSheets() {
  setTimeout(() => { checkDwgCrash().then(() => { if ($('#scr-box').classList.contains('on')) renderSheets(); }).catch(() => {}); }, 1200);
  $('#bAdd').onclick = addSheets;
  $('#bFind').oninput = (e) => { B.find = e.target.value; renderSheets(); };
  $('#svClose').onclick = () => { closeViewer(); renderSheets(); };
  $('#svPrev').onclick = () => { if (V.src && V.num > 1) showPage(V.num - 1); };
  $('#svNext').onclick = () => { if (V.src && V.num < V.src.pages) showPage(V.num + 1); };
  $('#svFit').onclick = () => { if (V.page) fit(); };
  bindGestures();
}
