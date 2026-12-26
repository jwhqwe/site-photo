// 실 경계 고치기: 실 구역(다각형)을 도면 위에서 직접 고친다.
// 꼭짓점 끌기(이웃 실과 붙은 꼭짓점은 같이 움직임), 변을 눌러 꼭짓점 넣기, 새로 그리기, 실 이름 바꾸기, 되돌리기.
// 고친 것은 이 폰의 층 기록에 바로 저장되고, 도면 파일을 새로 넣어도 그대로 남는다.
import { el, toast, yymmdd, today, fileSafe, shareOrDownload } from './util.js';
import { choose, promptText, confirmBox, pickFiles } from './ui.js';
import { svg, ptsAttr, pieceAt, forgetPiece, inPiece } from './plan.js';
import * as db from './db.js';

const WIDE = () => window.matchMedia('(min-width: 700px)').matches;
const SNAP_V = 11, SNAP_E = 8, SNAP_G = 6, GRAB = 16, GLUE = 0.35; // screen px, except GLUE (pt)

export function makeRoomEditor({ PV, usePlan, getFloor, onClose, forgetFloors }) {
  let E = null, root = null;

  const clone = (x) => JSON.parse(JSON.stringify(x));
  const area = (r) => { let a = 0; for (let i = 0, j = r.length - 1; i < r.length; j = i++) a += (r[j][0] + r[i][0]) * (r[j][1] - r[i][1]); return Math.abs(a / 2) * 0.0796; };
  const roomName = (i) => { const r = E.fl.rooms[i]; return r ? r.name + (r.code ? ` ${r.code}` : '') : '?'; };

  function build() {
    root = el('div', { id: 'roomEdit', class: 'overlay re-screen', hidden: true },
      el('div', { class: 're-top' },
        el('button', { class: 'btn', onclick: close }, '‹ 끝'),
        el('b', { id: 'reTitle' }, '실 고치기'),
        el('span', { class: 'spacer' }),
        el('button', { id: 'reUndo', class: 'btn', onclick: undo }, '되돌리기'),
        el('button', { class: 'icon-btn', 'aria-label': '더보기', onclick: more }, '⋯')),
      el('div', { id: 'reHint', class: 'sh-hint' }),
      el('div', { id: 'reHost', class: 'plan-host' }),
      el('div', { id: 'reBar', class: 're-bar' }));
    document.body.append(root);
    // on a computer: Ctrl+Z 되돌리기, Delete 꼭짓점 빼기, Esc 고르기 풀기·그리기 취소, Enter 그리기 완료
    document.addEventListener('keydown', (e) => {
      if (!E || root.hidden || document.querySelector('#dialog:not([hidden])')) return;
      if (/^(INPUT|TEXTAREA|SELECT)$/.test((e.target && e.target.tagName) || '')) return;
      const k = e.key;
      if ((e.ctrlKey || e.metaKey) && (k === 'z' || k === 'Z')) { e.preventDefault(); undo(); }
      else if ((k === 'Delete' || k === 'Backspace') && E.mode === 'edit' && E.sel >= 0 && E.vsel !== -1) { e.preventDefault(); dropVertex(); }
      else if ((k === 'Delete' || k === 'Backspace') && E.mode === 'draw' && E.draft.length) { e.preventDefault(); E.draft.pop(); PV.redrawDynamic(); render(); }
      else if (k === 'Escape') { e.preventDefault(); if (E.mode === 'draw') { E.mode = 'edit'; E.draft = []; } else { E.sel = -1; E.vsel = -1; } PV.redrawDynamic(); render(); }
      else if (k === 'Enter' && E.mode === 'draw' && E.draft.length >= 3) { e.preventDefault(); finishDraw(); }
    });
  }

  // ------------------------------------------------------------ open / close / save
  async function open(key) {
    if (!root) build();
    const fl = await getFloor(key);
    if (!fl) { toast('층 정보가 없어요'); return; }
    if (!fl.roomPolys) { toast('이 도면 파일에는 실 경계 정보가 없어요. 새 도면 파일을 넣어 주세요', 3000); return; }
    E = { key, fl, sel: -1, vsel: -1, mode: 'edit', draft: [], undo: [], grab: null, saveT: 0, changed: false };
    root.hidden = false;
    $t('#reTitle').textContent = `${fl.label} 실 고치기`;
    await usePlan({ name: 'roomedit', host: $t('#reHost'), floor: key, rooms: true, save: false,
      onTap, onPress, onDragStart, onDrag, onDragEnd, drawStatic, drawDynamic });
    const gone = cleanAll();
    if (gone) { E.changed = true; E.fl.roomEdited = E.fl.roomEdited || Date.now(); E.fl.roomPolys = E.fl.roomPolys.slice(); await db.put('floors', E.fl); toast(`겹쳐 있던 꼭짓점 ${gone}개를 정리했어요`, 2600); }
    PV.drawRooms();
    PV.showRooms(true);
    render();
  }
  async function close() {
    if (!E) return;
    await flush();
    const changed = E.changed, key = E.key;
    E = null;
    root.hidden = true;
    if (onClose) onClose(key, changed);
  }
  function $t(sel) { return root.querySelector(sel); }

  function snapshot() {
    E.undo.push(JSON.stringify({ rooms: E.fl.rooms, polys: E.fl.roomPolys }));
    if (E.undo.length > 60) E.undo.shift();
  }
  // a change is done: keep it on the phone (a moment later, so dragging stays smooth)
  function commit(redrawAll = true) {
    E.changed = true;
    if (!E.fl.roomPolysOrig) { E.fl.roomPolysOrig = E.origPolys || null; E.fl.roomsOrig = E.origRooms || null; }
    E.fl.roomPolys = E.fl.roomPolys.slice(); // a new list: colours and caches follow it
    E.fl.roomEdited = Date.now();
    if (redrawAll) PV.drawRooms();
    PV.refresh();
    clearTimeout(E.saveT);
    E.saveT = setTimeout(flush, 500);
    render();
  }
  async function flush() {
    if (!E) return;
    clearTimeout(E.saveT); E.saveT = 0;
    if (!E.changed) return;
    try { await db.put('floors', E.fl); } catch (e) { toast('저장하지 못했어요: ' + (e && e.message || e), 3000); }
  }
  function undo() {
    if (!E || !E.undo.length) return;
    const s = JSON.parse(E.undo.pop());
    E.fl.rooms = s.rooms; E.fl.roomPolys = s.polys;
    if (E.sel >= E.fl.roomPolys.length) E.sel = -1;   // keep the room picked, so the next fix is one click away
    E.vsel = -1;
    commit();
  }

  // ------------------------------------------------------------ geometry helpers
  const near = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  // corners stacked on the same spot, and out-and-back spikes, are not corners: drop them
  function cleanRing(r) {
    let a = r.slice(), changed = true;
    while (changed && a.length >= 3) {
      changed = false;
      for (let i = 0; i < a.length && a.length >= 3; i++) {
        const n = a.length, p = a[(i - 1 + n) % n], q = a[i], nx = a[(i + 1) % n];
        if (near(q, nx) < 0.02) { a.splice(i, 1); changed = true; i--; continue; }
        if (near(p, nx) < 0.02) { a.splice(i, 1); changed = true; i--; continue; }   // a spike: its tip goes, the twin goes on the next pass
      }
    }
    return a.length >= 3 ? a : null;
  }
  // returns how many corners went; pieces left with no outline are removed
  function cleanAll() {
    let gone = 0;
    const P = [];
    for (const pc of E.fl.roomPolys) {
      const rings = [];
      pc.rings.forEach((r, k) => { const c = cleanRing(r); gone += r.length - (c ? c.length : 0); if (c) rings.push(c); else if (k === 0) rings.length = 0; });
      if (rings.length && cleanRing(pc.rings[0])) P.push(rings.length === pc.rings.length && rings.every((r, k) => r.length === pc.rings[k].length) ? pc : { ...pc, rings });
    }
    if (gone) E.fl.roomPolys = P;
    return gone;
  }
  function cleanPiece(i) {
    const pc = E.fl.roomPolys[i];
    if (!pc) return;
    const rings = pc.rings.map(cleanRing);
    if (!rings[0]) { E.fl.roomPolys.splice(i, 1); if (E.sel === i) { E.sel = -1; E.vsel = -1; } return; }
    E.fl.roomPolys[i] = { ...pc, rings: rings.filter(Boolean) };
    forgetPiece(pc);
  }
  function proj(p, a, b) {
    const dx = b[0] - a[0], dy = b[1] - a[1], L = dx * dx + dy * dy;
    let t = L ? ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L : 0;
    t = Math.max(0, Math.min(1, t));
    return [a[0] + t * dx, a[1] + t * dy];
  }
  // where a point should land: another room's corner, another room's edge, a grid line
  function snap(p, skip) {
    const px = PV.ptPerPx();
    let best = null, bd = SNAP_V * px;
    E.fl.roomPolys.forEach((pc, i) => pc.rings.forEach((r, ri) => r.forEach((q, vi) => {
      if (skip && skip.has(`${i}:${ri}:${vi}`)) return;
      const d = near(p, q);
      if (d < bd) { bd = d; best = [q[0], q[1]]; }
    })));
    if (best) return best;
    bd = SNAP_E * px;
    E.fl.roomPolys.forEach((pc, i) => pc.rings.forEach((r, ri) => {
      for (let k = 0; k < r.length; k++) {
        const k2 = (k + 1) % r.length;
        if (skip && (skip.has(`${i}:${ri}:${k}`) || skip.has(`${i}:${ri}:${k2}`))) continue;
        const q = proj(p, r[k], r[k2]), d = near(p, q);
        if (d < bd) { bd = d; best = q; }
      }
    }));
    if (best) return best;
    const g = E.fl.grid, out = [p[0], p[1]];
    if (g) {
      for (const v of Object.values(g.x || {})) if (Math.abs(v - p[0]) < SNAP_G * px) out[0] = v;
      for (const v of Object.values(g.y || {})) if (Math.abs(v - p[1]) < SNAP_G * px) out[1] = v;
    }
    return out;
  }
  function vertexNear(p, pi) {
    const pc = E.fl.roomPolys[pi], tol = GRAB * PV.ptPerPx();
    let best = null, bd = tol;
    pc.rings.forEach((r, ri) => r.forEach((q, vi) => { const d = near(p, q); if (d < bd) { bd = d; best = [ri, vi]; } }));
    return best;
  }
  function edgeNear(p, pi) {
    const pc = E.fl.roomPolys[pi], tol = SNAP_E * 1.4 * PV.ptPerPx();
    let best = null, bd = tol;
    pc.rings.forEach((r, ri) => { for (let k = 0; k < r.length; k++) { const q = proj(p, r[k], r[(k + 1) % r.length]), d = near(p, q); if (d < bd) { bd = d; best = { ri, k, q }; } } });
    return best;
  }

  // ------------------------------------------------------------ taps and drags
  function onTap(p) {
    if (E.mode === 'draw') {
      E.draft.push(snap(p));
      PV.redrawDynamic(); render();
      return;
    }
    if (E.sel >= 0) {
      const v = vertexNear(p, E.sel);
      if (v) { E.vsel = v; PV.redrawDynamic(); render(); return; }
      const e = edgeNear(p, E.sel);
      if (e) {
        snapshot();
        const pc = E.fl.roomPolys[E.sel];
        pc.rings[e.ri].splice(e.k + 1, 0, [+e.q[0].toFixed(2), +e.q[1].toFixed(2)]);
        forgetPiece(pc);
        E.vsel = [e.ri, e.k + 1];
        commit(false); PV.updateRoomPiece(E.sel);
        toast('꼭짓점을 넣었어요. 끌어서 옮기세요');
        return;
      }
    }
    E.sel = pieceAt(E.fl, p); E.vsel = -1;
    PV.redrawDynamic(); render();
  }
  function onPress(p) {
    if (E.mode !== 'edit' || E.sel < 0) return null;
    const v = vertexNear(p, E.sel);
    if (!v) return null;
    const q = E.fl.roomPolys[E.sel].rings[v[0]][v[1]];
    E.grab = { ri: v[0], vi: v[1] };
    return { mode: 'grab', offset: [q[0] - p[0], q[1] - p[1]] };
  }
  function onDragStart() {
    if (!E.grab) return;
    snapshot();
    const pc = E.fl.roomPolys[E.sel], q0 = pc.rings[E.grab.ri][E.grab.vi];
    // corners of neighbouring rooms sitting on this one move with it, so shared walls stay shared
    const glued = [[E.sel, E.grab.ri, E.grab.vi]];
    E.fl.roomPolys.forEach((o, i) => o.rings.forEach((r, ri) => {
      if (i === E.sel && ri === E.grab.ri) return;
      let best = -1, bd = GLUE;
      r.forEach((q, vi) => { const d = near(q, q0); if (d <= bd) { bd = d; best = vi; } });
      if (best >= 0) glued.push([i, ri, best]);   // one corner per outline, or corners of one outline would stack up
    }));
    E.grab.glued = glued;
    E.grab.skip = new Set(glued.map((g) => g.join(':')));
    E.vsel = [E.grab.ri, E.grab.vi];
  }
  function onDrag(q) {
    if (!E.grab || !E.grab.glued) return;
    const s = snap(q, E.grab.skip), pt = [+s[0].toFixed(2), +s[1].toFixed(2)];
    const touched = new Set();
    for (const [i, ri, vi] of E.grab.glued) { E.fl.roomPolys[i].rings[ri][vi] = pt.slice(); touched.add(i); }
    for (const i of touched) { forgetPiece(E.fl.roomPolys[i]); PV.updateRoomPiece(i); }
    PV.redrawDynamic();
  }
  function onDragEnd() {
    if (!E.grab) return;
    const touched = [...new Set((E.grab.glued || []).map((g) => g[0]))].sort((a, b) => b - a);
    const n0 = E.fl.roomPolys.length;
    for (const i of touched) cleanPiece(i);
    E.grab = null;
    if (E.sel >= 0 && E.vsel !== -1) { const r = E.fl.roomPolys[E.sel] && E.fl.roomPolys[E.sel].rings[E.vsel[0]]; if (!r || E.vsel[1] >= r.length) E.vsel = -1; }
    commit(E.fl.roomPolys.length !== n0 || true);
  }

  // ------------------------------------------------------------ drawing on the plan
  function drawStatic() {}
  // room names at a fixed screen size (redrawn with the zoom, so they stay sharp); only where the room is big enough on screen
  function drawNames(g, px) {
    E.fl.roomPolys.forEach((pc) => {
      const r = pc.rings[0];
      let a = 0, x = 0, y = 0;
      for (let i = 0, j = r.length - 1; i < r.length; j = i++) a += (r[j][0] + r[i][0]) * (r[j][1] - r[i][1]);
      if (Math.abs(a / 2) / (px * px) < 2500) return;
      for (const q of r) { x += q[0]; y += q[1]; }
      let c = [x / r.length, y / r.length];
      if (!inPiece(c, pc)) c = r[0];
      const t = svg('text', { x: c[0], y: c[1], class: 're-name', 'font-size': 13 * px, 'stroke-width': 3 * px }, g);
      t.textContent = E.fl.rooms[pc.r] ? E.fl.rooms[pc.r].name : '?';
    });
  }
  function drawDynamic(g, px) {
    drawNames(g, px);
    if (E.mode === 'draw') {
      if (E.draft.length) {
        svg('polyline', { points: ptsAttr(E.draft), class: 're-draft' }, g);
        if (E.draft.length > 2) svg('line', { x1: E.draft[E.draft.length - 1][0], y1: E.draft[E.draft.length - 1][1], x2: E.draft[0][0], y2: E.draft[0][1], class: 're-draft close' }, g);
        for (const q of E.draft) svg('circle', { cx: q[0], cy: q[1], r: 5 * px, class: 're-v' }, g);
      }
      return;
    }
    if (E.sel < 0 || !E.fl.roomPolys[E.sel]) return;
    const pc = E.fl.roomPolys[E.sel];
    for (const r of pc.rings) svg('polygon', { points: ptsAttr(r), class: 're-sel' }, g);
    pc.rings.forEach((r, ri) => r.forEach((q, vi) => {
      const on = E.vsel !== -1 && E.vsel[0] === ri && E.vsel[1] === vi;
      svg('circle', { cx: q[0], cy: q[1], r: (on ? 8 : 6) * px, class: on ? 're-v on' : 're-v' }, g);
    }));
  }

  // ------------------------------------------------------------ the bar under the plan
  function render() {
    if (!E) return;
    $t('#reUndo').disabled = !E.undo.length;
    const hint = $t('#reHint'), bar = $t('#reBar');
    const B = (t, fn, cls = 'btn') => el('button', { class: cls, onclick: fn }, t);
    if (E.mode === 'draw') {
      hint.textContent = `모서리를 차례로 누르세요 (${E.draft.length}점). 다른 실 모서리·변과 그리드에 붙어요.`;
      bar.replaceChildren(
        B('한 점 빼기', () => { E.draft.pop(); PV.redrawDynamic(); render(); }),
        B('취소', () => { E.mode = 'edit'; E.draft = []; PV.redrawDynamic(); render(); }),
        el('button', { class: 'btn primary', disabled: E.draft.length < 3, onclick: finishDraw }, '완료'));
      return;
    }
    if (E.sel < 0) {
      hint.textContent = WIDE() ? '고칠 실을 클릭하세요. 휠로 확대, 빈 곳을 끌면 이동. Ctrl+Z 되돌리기 · Delete 꼭짓점 빼기 · Esc 풀기' : '고칠 실을 누르세요. 두 손가락으로 움직이고 키워요.';
      bar.replaceChildren(B('새로 그리기', startDraw));
      return;
    }
    const pc = E.fl.roomPolys[E.sel];
    hint.textContent = `${roomName(pc.r)} · ${area(pc.rings[0]).toFixed(1)}㎡ — 꼭짓점을 끌어 옮기고, 변을 누르면 꼭짓점이 생겨요.`;
    bar.replaceChildren(
      B('이름', renamePiece),
      E.vsel !== -1 ? B('꼭짓점 빼기', dropVertex) : null,
      B('영역 지우기', dropPiece, 'btn danger'),
      B('새로 그리기', startDraw),
      B('고르기 풀기', () => { E.sel = -1; E.vsel = -1; PV.redrawDynamic(); render(); }));
  }

  // which room: an index, or { name, code } for a new one (the caller adds it after taking an undo step)
  async function pickRoom(title, cur) {
    const opts = [{ label: '새 실 이름…', value: -2 }];
    const order = E.fl.rooms.map((r, i) => i).sort((a, b) => E.fl.rooms[a].name.localeCompare(E.fl.rooms[b].name, 'ko', { numeric: true }));
    for (const i of order) opts.push({ label: roomName(i), value: i, current: i === cur });
    const v = await choose(title, opts);
    if (v === undefined || v === null) return null;
    if (v !== -2) return v;
    const name = String(await promptText('새 실 이름', '', { placeholder: '예: 창고-5', ok: '만들기', multiline: false }) || '').trim();
    if (!name) return null;
    const code = String(await promptText('실 번호 (없으면 비워 두세요)', '', { placeholder: '예: B176', ok: '확인', multiline: false }) || '').trim();
    return { name, code };
  }
  function roomIndex(v) {
    if (typeof v === 'number') return v;
    E.fl.rooms = [...E.fl.rooms, { code: v.code, name: v.name, type: 'room' }];
    return E.fl.rooms.length - 1;
  }
  async function renamePiece() {
    const pc = E.fl.roomPolys[E.sel];
    const v = await pickRoom('이 영역의 실', pc.r);
    if (v === null || v === pc.r) return;
    snapshot();
    E.fl.roomPolys[E.sel] = { ...pc, r: roomIndex(v) };
    commit();
  }
  function dropVertex() {
    const pc = E.fl.roomPolys[E.sel], [ri, vi] = E.vsel;
    if (pc.rings[ri].length <= 3) { toast('꼭짓점이 3개뿐이라 뺄 수 없어요'); return; }
    snapshot();
    pc.rings[ri].splice(vi, 1); forgetPiece(pc);
    E.vsel = -1;
    commit(false); PV.updateRoomPiece(E.sel);
  }
  async function dropPiece() {
    const pc = E.fl.roomPolys[E.sel];
    if (!(await confirmBox('영역 지우기', `${roomName(pc.r)} 영역(${area(pc.rings[0]).toFixed(1)}㎡)을 지울까요? 되돌리기로 살릴 수 있어요.`, '지우기', true))) return;
    snapshot();
    E.fl.roomPolys.splice(E.sel, 1);
    E.sel = -1; E.vsel = -1;
    commit();
  }
  function startDraw() { E.mode = 'draw'; E.draft = []; E.sel = -1; E.vsel = -1; PV.redrawDynamic(); render(); }
  async function finishDraw() {
    const ring = E.draft.map((q) => [+q[0].toFixed(2), +q[1].toFixed(2)]);
    const pick = await pickRoom('그린 영역의 실', -1);
    if (pick === null) return;
    let replace = false;
    if (typeof pick === 'number' && E.fl.roomPolys.some((pc) => pc.r === pick)) {
      const how = await choose(`${roomName(pick)}`, [{ label: '원래 영역을 지우고 이걸로 바꾸기', value: 'rep' }, { label: '원래 영역에 더하기', value: 'add' }]);
      if (!how) return;
      replace = how === 'rep';
    }
    snapshot();
    const v = roomIndex(pick);
    let P = E.fl.roomPolys;
    if (replace) P = P.filter((pc) => pc.r !== v);
    P.push({ r: v, rings: [ring] });   // drawn last: it lies on top of the rooms under it
    E.fl.roomPolys = P;
    E.mode = 'edit'; E.draft = []; E.sel = P.length - 1; E.vsel = -1;
    commit();
  }

  async function more() {
    const v = await choose('실 고치기', [
      { label: '고친 실 경계 내보내기 (파일)', value: 'export', desc: '컴퓨터에서 고친 것을 폰으로, 또는 저한테 보낼 때' },
      { label: '실 경계 파일 가져오기', value: 'import', desc: '다른 기기에서 내보낸 실경계_….json' },
      { label: '이 층을 처음 상태로', value: 'reset', desc: '도면 파일에 들어 있던 실 경계로 돌아가요' }]);
    if (v === 'export') {
      await flush();
      const floors = [];
      for (const f of (await db.all('floors'))) if (f.roomEdited && f.roomPolys) floors.push({ key: f.key, label: f.label, rooms: f.rooms, roomPolys: f.roomPolys, edited: f.roomEdited });
      if (!floors.length) { toast('아직 고친 층이 없어요'); return; }
      const blob = new Blob([JSON.stringify({ format: 'fieldphoto-rooms', version: 1, floors })], { type: 'application/json' });
      await shareOrDownload(blob, fileSafe(`실경계_${yymmdd(today())}.json`));
    } else if (v === 'import') {
      const files = await pickFiles({ accept: '.json,application/json' });
      if (!files || !files.length) return;
      await flush();
      try {
        const n = await applyRoomsFile(JSON.parse(await files[0].text()));
        // the open floor may have changed under us: reload it
        const key = E.key; E = null;
        if (forgetFloors) forgetFloors();
        await open(key);
        E.changed = true;   // so 끝 also re-fits the photos' room names
        toast(`${n}개 층의 실 경계를 가져왔어요`, 2400);
      } catch (e) { toast(e.message || String(e), 3000); }
    } else if (v === 'reset') {
      if (!E.fl.roomPolysOrig) { toast('고친 적이 없어요'); return; }
      if (!(await confirmBox('처음 상태로', `${E.fl.label}의 실 경계를 도면 파일에 있던 대로 돌릴까요?`, '돌리기', true))) return;
      snapshot();
      E.fl.roomPolys = clone(E.fl.roomPolysOrig); E.fl.rooms = clone(E.fl.roomsOrig || E.fl.rooms);
      E.fl.roomPolysOrig = null; E.fl.roomsOrig = null;
      E.sel = -1; E.vsel = -1;
      commit();
      E.fl.roomEdited = 0;
      await flush();
    }
  }

  return {
    open: async (key) => {
      await open(key);
      if (E && !E.fl.roomPolysOrig) { E.origPolys = clone(E.fl.roomPolys); E.origRooms = clone(E.fl.rooms); }
    },
    isOpen: () => !!E,
  };
}

// 실경계_….json (made by 내보내기 on another device) into this phone's floors; returns how many floors took it
export async function applyRoomsFile(obj) {
  if (!obj || obj.format !== 'fieldphoto-rooms' || !Array.isArray(obj.floors)) throw new Error('실 경계 파일이 아니에요');
  let n = 0;
  for (const g of obj.floors) {
    const f = await db.get('floors', g.key);
    if (!f || !Array.isArray(g.roomPolys) || !Array.isArray(g.rooms)) continue;
    await db.put('floors', { ...f, rooms: g.rooms, roomPolys: g.roomPolys, roomEdited: g.edited || Date.now(),
      roomPolysOrig: f.roomPolysOrig || f.roomPolys || null, roomsOrig: f.roomsOrig || f.rooms });
    n++;
  }
  if (!n) throw new Error('이 폰의 도면과 맞는 층이 없어요');
  return n;
}
